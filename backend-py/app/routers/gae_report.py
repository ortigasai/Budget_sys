"""GAE report - Main Report and Detailed Report, built from the CC-GL mapping
workbook (gae_cc_gl_mapping) with monthly series for four measures:

- budget   : KSSB V2 plan (sap_kssb_v2_raw.plan)
- actual   : FBL3N actuals for the current year (sap_fbl3n_raw.amount)
- forecast : actual for months already closed, HistoricalActuals' remaining
             monthly forecast for later months
- ly       : prior-year actuals (sap_gae_past_actual_raw)

The frontend picks months/quarters/YTD and the two measures to compare from
these 12-month arrays, so one response serves every Primary Comparison.
"""

from __future__ import annotations

import re
from collections import defaultdict
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import bindparam, text
from sqlmodel import Session, select

from ..auth import AuthedUser, get_current_user
from ..db import get_session
from ..models_phase1 import FiscalCycleConfig, HistoricalActuals
from ..models_phase4 import GaeReportBudgetCut, ReportAccessGrant
from ..models_sap_raw import GaeCcGlMapping, SapFbl3nRaw, SapGaePastActualRaw, SapKssbV2Raw

router = APIRouter(prefix="/reports", tags=["reports"])

MAIN_MANPOWER = [("Salaries", "salaries"), ("PB", "pb"), ("Retirement", "retirement"), ("Employee Benefits", "employee benefits")]
MAIN_NON_MANPOWER = [
    ("Professional fees", "professional fees"),
    ("Taxes & Licenses", "taxes & licenses"),
    ("Ad & Promo", "ad & promo"),
    ("Contracted services", "contracted services"),
    ("Systems & Applications", "systems & applications"),
    ("MTS", "mts"),
    ("Others", "others"),
]
DETAIL_SECTIONS = [
    ("Salaries", "salaries", [
        "Regular Employee", "Guaranteed Bonus", "Office Staff (BTs)", "Project Employee", "OT Pay", "OJT", "Leave Encashment",
    ]),
    ("Employee Benefits", "employee benefits", [
        "Medical/Insurance", "Government Contributions", "Uniform", "Gas Allowance", "Employee Programs/Perks", "FBT", "Recruitment", "Trainings & Seminars",
    ]),
    ("Professional Fees", "professional fees", [
        "Internal and external consultants", "Open cases", "BOD", "Legal retainier fees", "Internal consultants", "Systems cost",
    ]),
    ("Contracted Services", "contracted services", ["Security", "Admin Staff", "Janitorial", "Contracted-Others"]),
    ("Others", "others", [
        "Entertainment, Amusement & Recreation", "Christmas Baskets", "Electricity & Water", "Insurance", "Postal & Communication",
        "BOD Meeting", "Rent", "Repairs & Maintenance", "Repairs & Maintenance - Vehicle", "Supplies", "Transportation & Travel",
        "Valle Verde", "Dues and Fees", "Donations, Contributions and Miscellaneous Expenses", "Research and Development",
        "Disallowed Input VAT", "Others",
    ]),
]


def _norm(s: str) -> str:
    return re.sub(r"\s+", " ", (s or "").strip().lower())


class SeriesOut(BaseModel):
    budget: list[float]
    actual: list[float]
    forecast: list[float]
    ly: list[float]
    # Last year's budget/plan (SAP KSSB V2 for fiscalYear - 1) - distinct from
    # `ly`, which is last year's actual.
    lyBudget: list[float]


class ReportRowOut(BaseModel):
    key: str
    label: str
    level: int  # 0 = section or grand total, 1 = line
    isTotal: bool
    series: SeriesOut


class GaeReportOut(BaseModel):
    fiscalYear: int
    asOfMonth: int
    main: list[ReportRowOut]
    detailed: list[ReportRowOut]
    unmappedSubTypes: list[str]


def _can_view(user: AuthedUser, session: Session) -> bool:
    if user.has_role("BUDGET_OFFICER") or (user.access is not None and user.can("reports", False)):
        return True
    return session.exec(select(ReportAccessGrant).where(ReportAccessGrant.user_id == user.id)).first() is not None


def _zeros() -> list[float]:
    return [0.0] * 12


def _empty() -> dict[str, list[float]]:
    return {"budget": _zeros(), "actual": _zeros(), "forecast": _zeros(), "ly": _zeros(), "lyBudget": _zeros()}


def _add(dst: list[float], src: list[float]) -> None:
    for i in range(12):
        dst[i] += src[i]


def _sum_aggs(*aggs: dict[str, list[float]]) -> dict[str, list[float]]:
    out = _empty()
    for a in aggs:
        for k in out:
            _add(out[k], a[k])
    return out


def _series(agg: dict[str, list[float]]) -> SeriesOut:
    return SeriesOut(budget=agg["budget"], actual=agg["actual"], forecast=agg["forecast"], ly=agg["ly"], lyBudget=agg["lyBudget"])


def _finalized_budget(session: Session, fiscal_year: int) -> dict[tuple[str, str], list[float]]:
    """Approved budget per (cost center, GL) from the Finalize & Upload snapshot.

    Each finalized line's monthly amounts come from its GAE request (the months
    the requestor entered). The finalized amount is proposed minus the budget cut,
    so the monthly amounts are scaled by finalized / proposed to apply the cut.
    """
    rows = session.execute(
        text(
            """
            select f."costCenter", f."glAccount", f.amount, r."proposedAmount", r."monthlyAmounts"
            from "FinalizedBudgetLine" f
            join "BudgetRequest" r on r.id = f."budgetRequestId"
            where f."fiscalYear" = :fy
            """
        ),
        {"fy": fiscal_year},
    ).all()
    out: dict[tuple[str, str], list[float]] = defaultdict(_zeros)
    for cost_center, gl_account, amount, proposed, monthly in rows:
        months = monthly if isinstance(monthly, list) else []
        factor = (amount / proposed) if proposed else 0.0
        for i in range(12):
            value = float(months[i]) if i < len(months) and months[i] is not None else 0.0
            out[(str(cost_center), str(gl_account))][i] += value * factor
    return out


def _current_forecast_year(session: Session) -> int:
    """forecastYear (targetCalendarYear - 1) - the real current calendar
    year, same rule the frontend applies (see fiscalCycle.ts). Falls back to
    the same default Node uses when the FiscalCycleConfig row hasn't been
    created yet.
    """
    config = session.get(FiscalCycleConfig, "singleton")
    target_year = config.targetCalendarYear if config else 2027
    return target_year - 1


def _load(session: Session, fiscal_year: int):
    pairs = {(m.cost_center, m.gl_account): m for m in session.exec(select(GaeCcGlMapping)).all()}
    # Only the columns used here: these tables are large, and whole rows are slow to load.
    budget: dict[tuple[str, str], list[float]] = defaultdict(_zeros)
    for r in session.exec(select(SapKssbV2Raw.cost_center, SapKssbV2Raw.gl_account, SapKssbV2Raw.month, SapKssbV2Raw.plan).where(SapKssbV2Raw.fiscal_year == fiscal_year)).all():
        key = (r.cost_center, r.gl_account)
        if key in pairs and 1 <= r.month <= 12:
            budget[key][r.month - 1] += r.plan
    # The approved (finalized) budget per CC-GL replaces SAP's plan for that CC-GL;
    # CC-GLs with no finalized budget keep the SAP plan.
    for key, series in _finalized_budget(session, fiscal_year).items():
        budget[key] = series
    actual: dict[tuple[str, str], list[float]] = defaultdict(_zeros)
    for r in session.exec(select(SapFbl3nRaw.cost_center, SapFbl3nRaw.gl_account, SapFbl3nRaw.month, SapFbl3nRaw.amount).where(SapFbl3nRaw.fiscal_year == fiscal_year)).all():
        key = (r.cost_center, r.gl_account)
        if key in pairs and 1 <= r.month <= 12:
            actual[key][r.month - 1] += r.amount
    remaining: dict[tuple[str, str], list[float]] = defaultdict(_zeros)
    # Forecast rows are stored under the Target Calendar Year (forecast year + 1).
    for h in session.exec(select(HistoricalActuals).where(HistoricalActuals.fiscalYear == fiscal_year + 1)).all():
        key = (h.costCenter, h.glAccount)
        if key not in pairs:
            continue
        for m, v in (h.monthlyRemainingForecast2026 or {}).items():
            try:
                mi = int(m)
            except (TypeError, ValueError):
                continue
            if 1 <= mi <= 12:
                remaining[key][mi - 1] += float(v or 0)
    ly: dict[tuple[str, str], list[float]] = defaultdict(_zeros)
    ly_year = fiscal_year - 1
    # sap_gae_past_actual_raw is a one-time import that only covers years
    # before the real current year (see its own docstring) - when the
    # requested fiscalYear is a budget-prep year ahead of the real current
    # year (e.g. 2027, with the real current year at 2026), "last year" IS
    # the real current year, whose actuals live in the continuously-synced
    # sap_fbl3n_raw instead.
    if ly_year == _current_forecast_year(session):
        for r in session.exec(select(SapFbl3nRaw.cost_center, SapFbl3nRaw.gl_account, SapFbl3nRaw.month, SapFbl3nRaw.amount).where(SapFbl3nRaw.fiscal_year == ly_year)).all():
            key = (r.cost_center, r.gl_account)
            if key in pairs and 1 <= r.month <= 12:
                ly[key][r.month - 1] += r.amount
    else:
        for r in session.exec(select(SapGaePastActualRaw.cost_center, SapGaePastActualRaw.gl_account, SapGaePastActualRaw.month, SapGaePastActualRaw.amount).where(SapGaePastActualRaw.fiscal_year == ly_year)).all():
            key = (r.cost_center, r.gl_account)
            if key in pairs and 1 <= r.month <= 12:
                ly[key][r.month - 1] += r.amount
    # Last year's budget/plan - same source (sap_kssb_v2_raw) as the current
    # year's `budget` above, just for fiscal_year - 1. No "finalized budget"
    # override here (that override only applies to the year currently being
    # finalized, not a prior, already-closed year).
    ly_budget: dict[tuple[str, str], list[float]] = defaultdict(_zeros)
    for r in session.exec(select(SapKssbV2Raw.cost_center, SapKssbV2Raw.gl_account, SapKssbV2Raw.month, SapKssbV2Raw.plan).where(SapKssbV2Raw.fiscal_year == ly_year)).all():
        key = (r.cost_center, r.gl_account)
        if key in pairs and 1 <= r.month <= 12:
            ly_budget[key][r.month - 1] += r.plan
    return pairs, budget, actual, remaining, ly, ly_budget


@router.get("/gae-report", response_model=GaeReportOut)
def gae_report(
    fiscalYear: int = 2026,
    user: AuthedUser = Depends(get_current_user),
    session: Session = Depends(get_session),
):
    if not _can_view(user, session):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "You don't have access to reports.")

    pairs, budget, actual, remaining, ly, ly_budget = _load(session, fiscalYear)
    as_of = max((i + 1 for key in actual for i, v in enumerate(actual[key]) if v), default=0)

    def forecast_for(key: tuple[str, str]) -> list[float]:
        return [actual[key][i] if (i + 1) <= as_of else remaining[key][i] for i in range(12)]

    # Each mapped (CC, GL) pair feeds its Main Report type and Detailed sub type.
    by_type: dict[str, dict[str, list[float]]] = defaultdict(_empty)
    by_sub: dict[tuple[str, str], dict[str, list[float]]] = defaultdict(_empty)
    for key, m in pairs.items():
        t = _norm(m.type)
        sub = _norm(m.sub_type)
        series = {"budget": budget[key], "actual": actual[key], "forecast": forecast_for(key), "ly": ly[key], "lyBudget": ly_budget[key]}
        for name, values in series.items():
            _add(by_type[t][name], values)
            _add(by_sub[(t, sub)][name], values)

    main: list[ReportRowOut] = []
    manpower_aggs = []
    for label, norm in MAIN_MANPOWER:
        agg = by_type.get(norm, _empty())
        manpower_aggs.append(agg)
        main.append(ReportRowOut(key=norm, label=label, level=1, isTotal=False, series=_series(agg)))
    total_manpower = _sum_aggs(*manpower_aggs)
    main.append(ReportRowOut(key="total-manpower", label="Total Manpower", level=0, isTotal=True, series=_series(total_manpower)))

    non_manpower_aggs = []
    for label, norm in MAIN_NON_MANPOWER:
        agg = by_type.get(norm, _empty())
        non_manpower_aggs.append(agg)
        main.append(ReportRowOut(key=norm, label=label, level=1, isTotal=False, series=_series(agg)))
    total_non_manpower = _sum_aggs(*non_manpower_aggs)
    main.append(ReportRowOut(key="total-non-manpower", label="Total Non-Manpower", level=0, isTotal=True, series=_series(total_non_manpower)))

    grand = _sum_aggs(total_manpower, total_non_manpower)
    main.append(ReportRowOut(key="total", label="TOTAL", level=0, isTotal=True, series=_series(grand)))
    pb = by_type.get("pb", _empty())
    without_pb = {k: [grand[k][i] - pb[k][i] for i in range(12)] for k in grand}
    main.append(ReportRowOut(key="total-without-pb", label="TOTAL w/o PB", level=0, isTotal=True, series=_series(without_pb)))

    # Detailed Report: each section lists its sub types, then a section total.
    detailed: list[ReportRowOut] = []
    unmapped: set[str] = set()
    for section_label, type_norm, subs in DETAIL_SECTIONS:
        known = {_norm(s) for s in subs}
        section_aggs = []
        for sub_label in subs:
            agg = by_sub.get((type_norm, _norm(sub_label)), _empty())
            section_aggs.append(agg)
            detailed.append(ReportRowOut(key=f"{type_norm}:{_norm(sub_label)}", label=sub_label, level=1, isTotal=False, series=_series(agg)))
        # Mapped sub types the list doesn't name roll into this section's own
        # catch-all lines, so nothing mapped is dropped from the totals.
        for (t, s), agg in sorted(by_sub.items()):
            if t == type_norm and s not in known:
                unmapped.add(s)
                section_aggs.append(agg)
                detailed.append(ReportRowOut(key=f"{t}:{s}", label=s or "(no sub type)", level=1, isTotal=False, series=_series(agg)))
        detailed.append(ReportRowOut(key=f"total-{type_norm}", label=f"Total {section_label}", level=0, isTotal=True, series=_series(_sum_aggs(*section_aggs))))

    return GaeReportOut(fiscalYear=fiscalYear, asOfMonth=as_of, main=main, detailed=detailed, unmappedSubTypes=sorted(unmapped))


# ---------------------------------------------------------------------------
# Budget Finalization & Upload's GAE Report: the same Main/Detailed rows, built
# from the year's GAE requests that reached the Budget Officer (pending review
# or finalized) - Budget is what was requested, Budget Cut is the Budget
# Officer's cut on those requests, Additional Budget Cut is typed on the report
# line itself (gae_report_budget_cut, report-level only), and Revised Budget is
# Budget less both cuts.
# Actual and Forecast are the current year's (the year before the budget year),
# from the same sources and CC-GL mapping as the Reports page's GAE Report:
# Actual = year-to-date actuals, Forecast = actuals for closed months plus the
# remaining forecast, i.e. the full-year estimate.
# ---------------------------------------------------------------------------

FINALIZATION_STAGES = ("BUDGET_OFFICER_REVIEW", "APPROVED")

# (budget, cut, actual, forecast)
Agg = tuple[float, float, float, float]
ZERO: Agg = (0.0, 0.0, 0.0, 0.0)


class CutRowOut(BaseModel):
    key: str
    label: str
    level: int
    isTotal: bool
    budget: float
    cut: float
    # Typed on this report; a Main line's is the sum of its Detailed lines' when
    # they were entered there instead.
    additionalCut: float = 0.0
    # Can an Additional Budget Cut be typed on this line (by a Budget Officer)?
    editable: bool = False
    # Where it was entered when not here: "main" or "detailed".
    enteredIn: str | None = None
    revised: float
    actual: float
    forecast: float


class UnmappedCcGlOut(BaseModel):
    costCenter: str
    glAccount: str
    budget: float
    cut: float


class GaeCutReportOut(BaseModel):
    fiscalYear: int
    # The year Actual and Forecast are for (fiscalYear - 1), and the last month
    # with actuals in it (0 = none yet).
    comparisonYear: int
    asOfMonth: int
    requestCount: int
    # Budget Officers type the Additional Budget Cuts; others only see them.
    canEdit: bool
    main: list[CutRowOut]
    detailed: list[CutRowOut]
    unmapped: list[UnmappedCcGlOut]


def _cut_row(key: str, label: str, level: int, is_total: bool, agg: Agg) -> CutRowOut:
    budget, cut, actual, forecast = agg
    return CutRowOut(key=key, label=label, level=level, isTotal=is_total, budget=budget, cut=cut, revised=budget - cut, actual=actual, forecast=forecast)


def _plus(*aggs: Agg) -> Agg:
    return tuple(sum(a[i] for a in aggs) for i in range(4))  # type: ignore[return-value]


def _apply_additional_cuts(main: list[CutRowOut], detailed: list[CutRowOut], saved: dict[str, float]) -> None:
    """Puts the saved Additional Budget Cuts on the rows and their totals.

    A line that the Detailed Report breaks down (Salaries, Others, ...) can be
    cut either as a whole on the Main Report or per line on the Detailed
    Report, not both - so the two tables always show the same totals. Every
    other line can be cut, with or without a budget yet, so a Revised Budget
    can go below zero.
    """
    detail_total: dict[str, float] = defaultdict(float)
    for row in detailed:
        if not row.isTotal:
            detail_total[row.key.split(":", 1)[0]] += saved.get(row.key, 0.0)

    def settle(row: CutRowOut, amount: float) -> None:
        row.additionalCut = amount
        row.revised = row.budget - row.cut - amount

    by_key = {row.key: row for row in main}
    for row in main:
        if row.isTotal:
            continue
        from_detail = detail_total.get(row.key, 0.0)
        settle(row, saved.get(row.key, 0.0) + from_detail)
        row.enteredIn = "detailed" if from_detail else None
        row.editable = not from_detail

    def total_of(keys: list[str]) -> float:
        return sum(by_key[k].additionalCut for k in keys if k in by_key)

    manpower = total_of([norm for _, norm in MAIN_MANPOWER])
    non_manpower = total_of([norm for _, norm in MAIN_NON_MANPOWER])
    grand = manpower + non_manpower + total_of(["unmapped"])
    settle(by_key["total-manpower"], manpower)
    settle(by_key["total-non-manpower"], non_manpower)
    settle(by_key["total"], grand)
    settle(by_key["total-without-pb"], grand - by_key["pb"].additionalCut)

    for row in detailed:
        section = row.key[len("total-"):] if row.isTotal else row.key.split(":", 1)[0]
        on_main = saved.get(section, 0.0)
        if row.isTotal:
            settle(row, on_main + detail_total.get(section, 0.0))
        else:
            settle(row, saved.get(row.key, 0.0))
            row.editable = not on_main
        row.enteredIn = "main" if on_main else None


@router.get("/gae-budget-cut-report", response_model=GaeCutReportOut)
def gae_budget_cut_report(
    fiscalYear: int,
    user: AuthedUser = Depends(get_current_user),
    session: Session = Depends(get_session),
):
    if not (user.has_role("BUDGET_OFFICER") or user.can("finalization", False)):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "You don't have access to Budget Finalization & Upload.")
    return _build_cut_report(session, fiscalYear, user.has_role("BUDGET_OFFICER"))


class AdditionalCutIn(BaseModel):
    fiscalYear: int
    rowKey: str
    amount: float = Field(ge=0, allow_inf_nan=False)


@router.post("/gae-budget-cut-report/additional-cut", response_model=GaeCutReportOut)
def set_additional_cut(
    payload: AdditionalCutIn,
    user: AuthedUser = Depends(get_current_user),
    session: Session = Depends(get_session),
):
    """Saves one line's Additional Budget Cut (0 clears it) and returns the updated report."""
    if not user.has_role("BUDGET_OFFICER"):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only the Budget Officer can enter an Additional Budget Cut.")
    report = _build_cut_report(session, payload.fiscalYear, True)
    row = next((r for r in report.main + report.detailed if r.key == payload.rowKey and not r.isTotal), None)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "That report line no longer exists. Refresh the page.")
    amount = round(payload.amount, 2)
    if not row.editable:
        other = "Detailed Report" if row.enteredIn == "detailed" else "Main Report"
        raise HTTPException(status.HTTP_409_CONFLICT, f"{row.label}: the Additional Budget Cut was entered in the {other}. Clear it there first.")

    saved = session.exec(
        select(GaeReportBudgetCut).where(GaeReportBudgetCut.fiscal_year == payload.fiscalYear, GaeReportBudgetCut.row_key == payload.rowKey)
    ).first()
    if amount == 0:
        if saved:
            session.delete(saved)
    else:
        if saved is None:
            saved = GaeReportBudgetCut(fiscal_year=payload.fiscalYear, row_key=payload.rowKey, amount=amount, updated_by_id=user.id)
        saved.amount = amount
        saved.updated_by_id = user.id
        saved.updated_at = datetime.utcnow()
        session.add(saved)
    session.commit()
    # Only the Additional Budget Cuts changed, so put them on the report already built.
    _apply_additional_cuts(report.main, report.detailed, _saved_cuts(session, payload.fiscalYear))
    return report


def _saved_cuts(session: Session, fiscal_year: int) -> dict[str, float]:
    return {c.row_key: c.amount for c in session.exec(select(GaeReportBudgetCut).where(GaeReportBudgetCut.fiscal_year == fiscal_year)).all()}


def _build_cut_report(session: Session, fiscalYear: int, can_edit: bool) -> GaeCutReportOut:
    rows = session.execute(
        text(
            """
            select coalesce(r."costCenter", e."costCenter") as cc, coalesce(r."glAccount", e."glAccount") as gl,
                   r."proposedAmount", r."budgetCutAmount"
            from "BudgetRequest" r
            left join "ExpenseLineItem" e on e.id = r."expenseLineItemId"
            where r."requestCategory" = 'GAE' and r."fiscalYear" = :fy
              and r."currentStage"::text in :stages
            """
        ).bindparams(bindparam("stages", expanding=True)),
        {"fy": fiscalYear, "stages": list(FINALIZATION_STAGES)},
    ).all()

    # The current year's Actual / Forecast per mapped CC-GL, as the Reports page computes them.
    comparison_year = fiscalYear - 1
    pairs, _budget, actual, remaining, _ly, _ly_budget = _load(session, comparison_year)
    as_of = max((i + 1 for key in actual for i, v in enumerate(actual[key]) if v), default=0)

    by_type: dict[str, Agg] = defaultdict(lambda: ZERO)
    by_sub: dict[tuple[str, str], Agg] = defaultdict(lambda: ZERO)
    unmapped: dict[tuple[str, str], Agg] = defaultdict(lambda: ZERO)

    def add_mapped(m: GaeCcGlMapping, value: Agg) -> None:
        t, sub = _norm(m.type), _norm(m.sub_type)
        by_type[t] = _plus(by_type[t], value)
        by_sub[(t, sub)] = _plus(by_sub[(t, sub)], value)

    for key, m in pairs.items():
        act = sum(actual[key]) if key in actual else 0.0
        fc = sum(actual[key][i] if (i + 1) <= as_of else remaining[key][i] for i in range(12)) if (key in actual or key in remaining) else 0.0
        if act or fc:
            add_mapped(m, (0.0, 0.0, act, fc))

    for cc, gl, proposed, cut in rows:
        value: Agg = (float(proposed or 0), float(cut or 0), 0.0, 0.0)
        key = (str(cc or ""), str(gl or ""))
        m = pairs.get(key)
        if m is None:
            unmapped[key] = _plus(unmapped[key], value)
            continue
        add_mapped(m, value)

    saved = _saved_cuts(session, fiscalYear)

    zero = ZERO
    main: list[CutRowOut] = []
    manpower = [by_type.get(norm, zero) for _, norm in MAIN_MANPOWER]
    for (label, norm), agg in zip(MAIN_MANPOWER, manpower):
        main.append(_cut_row(norm, label, 1, False, agg))
    total_manpower = _plus(*manpower)
    main.append(_cut_row("total-manpower", "Total Manpower", 0, True, total_manpower))

    # Mapped types outside the listed Main Report lines go into Others, so the
    # totals still add up to every mapped request.
    listed = {norm for _, norm in MAIN_MANPOWER + MAIN_NON_MANPOWER}
    extra = _plus(*[agg for t, agg in by_type.items() if t not in listed]) if by_type else zero
    non_manpower = [_plus(by_type.get(norm, zero), extra) if norm == "others" else by_type.get(norm, zero) for _, norm in MAIN_NON_MANPOWER]
    for (label, norm), agg in zip(MAIN_NON_MANPOWER, non_manpower):
        main.append(_cut_row(norm, label, 1, False, agg))
    total_non_manpower = _plus(*non_manpower)
    main.append(_cut_row("total-non-manpower", "Total Non-Manpower", 0, True, total_non_manpower))

    unmapped_total = _plus(*unmapped.values()) if unmapped else zero
    # Kept while it has a saved cut, so the cut can still be seen and cleared.
    if unmapped or saved.get("unmapped"):
        main.append(_cut_row("unmapped", "Not in CC-GL mapping", 1, False, unmapped_total))
    grand = _plus(total_manpower, total_non_manpower, unmapped_total)
    main.append(_cut_row("total", "TOTAL", 0, True, grand))
    pb = by_type.get("pb", zero)
    main.append(_cut_row("total-without-pb", "TOTAL w/o PB", 0, True, tuple(grand[i] - pb[i] for i in range(4))))  # type: ignore[arg-type]

    detailed: list[CutRowOut] = []
    for section_label, type_norm, subs in DETAIL_SECTIONS:
        known = {_norm(s) for s in subs}
        section = []
        for sub_label in subs:
            agg = by_sub.get((type_norm, _norm(sub_label)), zero)
            section.append(agg)
            detailed.append(_cut_row(f"{type_norm}:{_norm(sub_label)}", sub_label, 1, False, agg))
        for (t, s), agg in sorted(by_sub.items()):
            if t == type_norm and s not in known:
                section.append(agg)
                detailed.append(_cut_row(f"{t}:{s}", s or "(no sub type)", 1, False, agg))
        detailed.append(_cut_row(f"total-{type_norm}", f"Total {section_label}", 0, True, _plus(*section)))

    _apply_additional_cuts(main, detailed, saved)

    return GaeCutReportOut(
        canEdit=can_edit,
        fiscalYear=fiscalYear,
        comparisonYear=comparison_year,
        asOfMonth=as_of,
        requestCount=len(rows),
        main=main,
        detailed=detailed,
        unmapped=[UnmappedCcGlOut(costCenter=cc, glAccount=gl, budget=a[0], cut=a[1]) for (cc, gl), a in sorted(unmapped.items())],
    )
