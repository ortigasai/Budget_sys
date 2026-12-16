"""gae report additional budget cut

Revision ID: c5e8a1d37f42
Revises: b4d2f6a8c1e3
Create Date: 2026-12-16 11:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
import sqlmodel


# revision identifiers, used by Alembic.
revision: str = 'c5e8a1d37f42'
down_revision: Union[str, None] = 'b4d2f6a8c1e3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'gae_report_budget_cut',
        sa.Column('id', sa.Integer(), nullable=False),
        sa.Column('fiscal_year', sa.Integer(), nullable=False),
        sa.Column('row_key', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
        sa.Column('amount', sa.Float(), nullable=False),
        sa.Column('updated_by_id', sqlmodel.sql.sqltypes.AutoString(), nullable=False),
        sa.Column('updated_at', sa.DateTime(), nullable=False),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('fiscal_year', 'row_key'),
    )
    op.create_index(op.f('ix_gae_report_budget_cut_fiscal_year'), 'gae_report_budget_cut', ['fiscal_year'], unique=False)


def downgrade() -> None:
    op.drop_index(op.f('ix_gae_report_budget_cut_fiscal_year'), table_name='gae_report_budget_cut')
    op.drop_table('gae_report_budget_cut')
