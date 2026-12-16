import { Router } from "express";
import { z } from "zod";
import { HeadcountRequestStage, RequestCategory, RequestStage } from "@prisma/client";
import { prisma } from "../prisma";
import { asyncHandler } from "../asyncHandler";
import { requireAuth } from "../middleware/auth";

// Inbox notifications: one per approval of the signed-in user's own requests,
// built from the approval records every stage already writes (ReviewDecision /
// HeadcountReviewDecision with decision APPROVE) - so every approval, from the
// first reviewer to the final Finalize & Upload, shows up with no extra
// bookkeeping. Approvals the user gave themselves are left out.
export const notificationsRouter = Router();

const MAX_NOTIFICATIONS = 300;
const MAX_DISMISSED = 2000;

// What a closed notification is remembered by. The time is part of it so a
// later approval of the same batch at the same stage shows up again.
const dismissKey = (n: { id: string; at: string }) => `${n.id}@${n.at}`;

// SBU template uploads are approved as one batch (one record per line), so
// they become one notification per batch approval instead of one per line.
const SBU_BATCH_TAB: Partial<Record<RequestCategory, string>> = {
  DOE: "doe",
  COMMISSION: "commission",
  REVENUE: "revenue",
  COST_OF_SALES: "cos",
  DEPRECIATION_AMORTIZATION: "da",
  INTEREST_EXPENSE: "interest",
};

export interface NotificationOut {
  id: string;
  at: string;
  kind: "budget" | "sbu-batch" | "headcount";
  requestCategory: string | null;
  title: string;
  ticket: string | null;
  // The stage that was approved, and where the request is now.
  stage: string;
  nowStage: string;
  final: boolean;
  approvedBy: string;
  comment: string | null;
  amount: number | null;
  lineCount: number | null;
  link: string;
}

notificationsRouter.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const me = req.user!.id;
    const [user, decisions, headcountDecisions] = await Promise.all([
      prisma.user.findUnique({ where: { id: me }, select: { notificationsSeenAt: true, notificationsClearedAt: true, dismissedNotificationIds: true } }),
      prisma.reviewDecision.findMany({
        where: { decision: "APPROVE", decidedById: { not: me }, budgetRequest: { createdById: me } },
        orderBy: { timestamp: "desc" },
        take: 5000,
        include: {
          decidedBy: { select: { name: true } },
          budgetRequest: {
            select: {
              id: true,
              ticketNumber: true,
              requestCategory: true,
              currentStage: true,
              projectTitle: true,
              costCenter: true,
              glAccount: true,
              sbu: true,
              bulkUploadBatchId: true,
              proposedAmount: true,
              budgetCutAmount: true,
              expenseLineItem: { select: { name: true } },
            },
          },
        },
      }),
      prisma.headcountReviewDecision.findMany({
        where: { decision: "APPROVE", decidedById: { not: me }, additionalHeadcountRequest: { createdById: me } },
        orderBy: { timestamp: "desc" },
        take: 500,
        include: {
          decidedBy: { select: { name: true } },
          additionalHeadcountRequest: { select: { id: true, code: true, position: true, currentStage: true, company: { select: { code: true } } } },
        },
      }),
    ]);

    const out: NotificationOut[] = [];
    // The newest APPROVE on a request that is now APPROVED is its final one.
    const seenRequest = new Set<string>();
    const batchGroups = new Map<string, NotificationOut>();

    for (const d of decisions) {
      const r = d.budgetRequest;
      const isLatest = !seenRequest.has(r.id);
      seenRequest.add(r.id);
      const final = isLatest && r.currentStage === RequestStage.APPROVED;
      const net = r.proposedAmount - r.budgetCutAmount;
      const tab = SBU_BATCH_TAB[r.requestCategory];
      if (tab && r.bulkUploadBatchId) {
        const key = `${r.bulkUploadBatchId}|${d.stage}|${d.decidedById}`;
        const group = batchGroups.get(key);
        if (group) {
          group.lineCount! += 1;
          group.amount! += net;
          group.final = group.final || final;
          continue;
        }
        const n: NotificationOut = {
          id: `batch-${key}`,
          at: d.timestamp.toISOString(),
          kind: "sbu-batch",
          requestCategory: r.requestCategory,
          // The page words it as "<type> upload — <SBU>".
          title: r.sbu ?? "",
          ticket: r.ticketNumber,
          stage: d.stage,
          nowStage: r.currentStage,
          final,
          approvedBy: d.decidedBy.name,
          comment: d.comment,
          amount: net,
          lineCount: 1,
          link: `/requests/new?tab=${tab}&batch=${r.bulkUploadBatchId}`,
        };
        batchGroups.set(key, n);
        out.push(n);
        continue;
      }
      out.push({
        id: d.id,
        at: d.timestamp.toISOString(),
        kind: "budget",
        requestCategory: r.requestCategory,
        title: (r.requestCategory === RequestCategory.NPC && r.projectTitle) || r.expenseLineItem?.name || (r.costCenter && r.glAccount ? `CC ${r.costCenter} / GL ${r.glAccount}` : "Budget request"),
        ticket: r.ticketNumber,
        stage: d.stage,
        nowStage: r.currentStage,
        final,
        approvedBy: d.decidedBy.name,
        comment: d.comment,
        amount: net,
        lineCount: null,
        link: `/requests/${r.id}`,
      });
    }

    const seenHeadcount = new Set<string>();
    for (const d of headcountDecisions) {
      const r = d.additionalHeadcountRequest;
      const isLatest = !seenHeadcount.has(r.id);
      seenHeadcount.add(r.id);
      out.push({
        id: d.id,
        at: d.timestamp.toISOString(),
        kind: "headcount",
        requestCategory: null,
        title: `${r.position} — ${r.company.code}`,
        ticket: r.code,
        stage: d.stage,
        nowStage: r.currentStage,
        final: isLatest && r.currentStage === HeadcountRequestStage.APPROVED,
        approvedBy: d.decidedBy.name,
        comment: d.comment,
        amount: null,
        lineCount: null,
        link: `/requests/headcount/${r.id}`,
      });
    }

    out.sort((a, b) => b.at.localeCompare(a.at));
    // Leave out the ones the user has closed.
    const clearedAt = user?.notificationsClearedAt?.toISOString() ?? null;
    const dismissed = new Set(user?.dismissedNotificationIds ?? []);
    const notifications = out.filter((n) => !(clearedAt && n.at <= clearedAt) && !dismissed.has(dismissKey(n))).slice(0, MAX_NOTIFICATIONS);
    const seenAt = user?.notificationsSeenAt?.toISOString() ?? null;
    res.json({
      notifications,
      seenAt,
      unreadCount: notifications.filter((n) => !seenAt || n.at > seenAt).length,
    });
  })
);

// Called when the user opens the Inbox: everything up to now counts as seen.
notificationsRouter.post(
  "/seen",
  requireAuth,
  asyncHandler(async (req, res) => {
    const seenAt = new Date();
    await prisma.user.update({ where: { id: req.user!.id }, data: { notificationsSeenAt: seenAt } });
    res.json({ seenAt: seenAt.toISOString() });
  })
);

// Close one notification ({ id, at }) or every one up to a time ({ upTo } -
// the newest one on screen, so an approval that came in after the page
// loaded isn't closed unseen). Only hides them; the approvals themselves stay
// on the request and in Review History.
notificationsRouter.post(
  "/close",
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = z.union([z.object({ id: z.string().min(1).max(300), at: z.string().datetime() }), z.object({ upTo: z.string().datetime() })]).parse(req.body);
    const me = req.user!.id;
    if ("upTo" in body) {
      const upTo = new Date(Math.min(new Date(body.upTo).getTime(), Date.now()));
      const current = await prisma.user.findUniqueOrThrow({ where: { id: me }, select: { notificationsClearedAt: true } });
      // Never move backwards (e.g. from an old, still-open tab).
      if (!current.notificationsClearedAt || upTo > current.notificationsClearedAt) {
        await prisma.user.update({ where: { id: me }, data: { notificationsClearedAt: upTo } });
      }
    } else {
      const { dismissedNotificationIds } = await prisma.user.findUniqueOrThrow({ where: { id: me }, select: { dismissedNotificationIds: true } });
      const key = dismissKey(body);
      if (!dismissedNotificationIds.includes(key)) {
        await prisma.user.update({ where: { id: me }, data: { dismissedNotificationIds: [...dismissedNotificationIds, key].slice(-MAX_DISMISSED) } });
      }
    }
    res.json({ ok: true });
  })
);
