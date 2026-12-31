"""Add electrical catalog, supplier pricing history, labor units and assemblies.

Requires Migration 2 revision 20261028_02_documents.
Prices are append-only records; use new records for price changes instead of
rewriting historical prices. Estimate snapshots will be added with estimates.
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = "20261028_03_catalog_pricing"
down_revision: Union[str, None] = "20261028_02_documents"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        "units_of_measure",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("code", sa.String(30), nullable=False),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("dimension", sa.String(30), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("code", name="uq_units_of_measure_code"),
        sa.CheckConstraint("dimension IN ('count','length','area','volume','mass','time','other')", name="ck_uom_dimension"),
    )

    op.create_table(
        "catalog_categories",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("organization_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("parent_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("code", sa.String(80), nullable=False),
        sa.Column("name", sa.String(160), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.ForeignKeyConstraint(["organization_id"], ["organizations.id"], name="fk_catalog_categories_organization_id", ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["parent_id"], ["catalog_categories.id"], name="fk_catalog_categories_parent_id", ondelete="RESTRICT"),
        sa.UniqueConstraint("organization_id", "code", name="uq_catalog_categories_org_code"),
    )
    op.create_index("ix_catalog_categories_parent_id", "catalog_categories", ["parent_id"])

    op.create_table(
        "catalog_items",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("organization_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("category_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("base_uom_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("sku", sa.String(100), nullable=True),
        sa.Column("name", sa.String(240), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("manufacturer", sa.String(160), nullable=True),
        sa.Column("manufacturer_part_number", sa.String(160), nullable=True),
        sa.Column("specifications", postgresql.JSONB(astext_type=sa.Text()), nullable=False, server_default=sa.text("'{}'::jsonb")),
        sa.Column("default_waste_factor", sa.Numeric(7, 5), nullable=False, server_default="0"),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.ForeignKeyConstraint(["organization_id"], ["organizations.id"], name="fk_catalog_items_organization_id", ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["category_id"], ["catalog_categories.id"], name="fk_catalog_items_category_id", ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["base_uom_id"], ["units_of_measure.id"], name="fk_catalog_items_base_uom_id", ondelete="RESTRICT"),
        sa.CheckConstraint("default_waste_factor >= 0 AND default_waste_factor <= 1", name="ck_catalog_items_waste_factor"),
    )
    op.create_index("ix_catalog_items_name", "catalog_items", ["name"])
    op.create_index("ix_catalog_items_category_active", "catalog_items", ["category_id", "is_active"])
    op.create_index("ix_catalog_items_org_sku", "catalog_items", ["organization_id", "sku"], unique=True, postgresql_where=sa.text("sku IS NOT NULL"))

    op.create_table(
        "suppliers",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("organization_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("supplier_code", sa.String(100), nullable=True),
        sa.Column("website_url", sa.String(500), nullable=True),
        sa.Column("contact_email", sa.String(320), nullable=True),
        sa.Column("contact_phone", sa.String(50), nullable=True),
        sa.Column("default_currency", sa.String(3), nullable=False, server_default="INR"),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.ForeignKeyConstraint(["organization_id"], ["organizations.id"], name="fk_suppliers_organization_id", ondelete="CASCADE"),
        sa.UniqueConstraint("organization_id", "supplier_code", name="uq_suppliers_org_code"),
        sa.CheckConstraint("char_length(default_currency) = 3", name="ck_suppliers_currency_length"),
    )
    op.create_index("ix_suppliers_name", "suppliers", ["name"])

    op.create_table(
        "price_lists",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("organization_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("supplier_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("currency", sa.String(3), nullable=False, server_default="INR"),
        sa.Column("region_code", sa.String(30), nullable=True),
        sa.Column("status", sa.String(20), nullable=False, server_default="draft"),
        sa.Column("source_type", sa.String(30), nullable=False, server_default="manual"),
        sa.Column("source_reference", sa.String(500), nullable=True),
        sa.Column("import_batch_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("effective_from", sa.Date(), nullable=False),
        sa.Column("effective_to", sa.Date(), nullable=True),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("published_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.ForeignKeyConstraint(["organization_id"], ["organizations.id"], name="fk_price_lists_organization_id", ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["supplier_id"], ["suppliers.id"], name="fk_price_lists_supplier_id", ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name="fk_price_lists_created_by", ondelete="SET NULL"),
        sa.CheckConstraint("status IN ('draft','published','archived')", name="ck_price_lists_status"),
        sa.CheckConstraint("source_type IN ('manual','csv_import','supplier_api','other')", name="ck_price_lists_source_type"),
        sa.CheckConstraint("char_length(currency) = 3", name="ck_price_lists_currency_length"),
        sa.CheckConstraint("effective_to IS NULL OR effective_to >= effective_from", name="ck_price_lists_effective_dates"),
    )
    op.create_index("ix_price_lists_supplier_effective", "price_lists", ["supplier_id", "status", "effective_from"])
    op.create_index("ix_price_lists_org_effective", "price_lists", ["organization_id", "status", "effective_from"])

    op.create_table(
        "catalog_item_prices",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("price_list_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("catalog_item_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("unit_of_measure_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("unit_price", sa.Numeric(14, 4), nullable=False),
        sa.Column("minimum_quantity", sa.Numeric(14, 4), nullable=False, server_default="1"),
        sa.Column("tax_included", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("valid_from", sa.Date(), nullable=True),
        sa.Column("valid_to", sa.Date(), nullable=True),
        sa.Column("source_reference", sa.String(500), nullable=True),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.ForeignKeyConstraint(["price_list_id"], ["price_lists.id"], name="fk_catalog_item_prices_price_list_id", ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["catalog_item_id"], ["catalog_items.id"], name="fk_catalog_item_prices_catalog_item_id", ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["unit_of_measure_id"], ["units_of_measure.id"], name="fk_catalog_item_prices_uom_id", ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name="fk_catalog_item_prices_created_by", ondelete="SET NULL"),
        sa.CheckConstraint("unit_price >= 0", name="ck_catalog_item_prices_unit_price_nonnegative"),
        sa.CheckConstraint("minimum_quantity > 0", name="ck_catalog_item_prices_min_qty_positive"),
        sa.CheckConstraint("valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from", name="ck_catalog_item_prices_valid_dates"),
    )
    op.create_index("ix_catalog_item_prices_item_created", "catalog_item_prices", ["catalog_item_id", "created_at"])
    op.create_index("ix_catalog_item_prices_list_item", "catalog_item_prices", ["price_list_id", "catalog_item_id"])

    op.create_table(
        "labor_units",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("organization_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("code", sa.String(100), nullable=False),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("unit_of_measure_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("hours_per_unit", sa.Numeric(12, 4), nullable=False),
        sa.Column("labor_rate", sa.Numeric(14, 4), nullable=True),
        sa.Column("currency", sa.String(3), nullable=False, server_default="INR"),
        sa.Column("effective_from", sa.Date(), nullable=False),
        sa.Column("effective_to", sa.Date(), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_by", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.ForeignKeyConstraint(["organization_id"], ["organizations.id"], name="fk_labor_units_organization_id", ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["unit_of_measure_id"], ["units_of_measure.id"], name="fk_labor_units_uom_id", ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["created_by"], ["users.id"], name="fk_labor_units_created_by", ondelete="SET NULL"),
        sa.CheckConstraint("hours_per_unit >= 0", name="ck_labor_units_hours_nonnegative"),
        sa.CheckConstraint("labor_rate IS NULL OR labor_rate >= 0", name="ck_labor_units_rate_nonnegative"),
        sa.CheckConstraint("effective_to IS NULL OR effective_to >= effective_from", name="ck_labor_units_effective_dates"),
        sa.CheckConstraint("char_length(currency) = 3", name="ck_labor_units_currency_length"),
        sa.UniqueConstraint("organization_id", "code", "effective_from", name="uq_labor_units_org_code_effective"),
    )
    op.create_index("ix_labor_units_active", "labor_units", ["organization_id", "is_active", "effective_from"])

    op.create_table(
        "assemblies",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("organization_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("code", sa.String(100), nullable=False),
        sa.Column("name", sa.String(240), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("output_uom_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False, server_default="1"),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        sa.ForeignKeyConstraint(["organization_id"], ["organizations.id"], name="fk_assemblies_organization_id", ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["output_uom_id"], ["units_of_measure.id"], name="fk_assemblies_output_uom_id", ondelete="RESTRICT"),
        sa.UniqueConstraint("organization_id", "code", "version", name="uq_assemblies_org_code_version"),
        sa.CheckConstraint("version > 0", name="ck_assemblies_version_positive"),
    )
    op.create_index("ix_assemblies_name", "assemblies", ["name"])

    op.create_table(
        "assembly_components",
        sa.Column("id", postgresql.UUID(as_uuid=True), primary_key=True, nullable=False),
        sa.Column("assembly_id", postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column("component_type", sa.String(20), nullable=False),
        sa.Column("catalog_item_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("labor_unit_id", postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column("quantity", sa.Numeric(14, 4), nullable=False),
        sa.Column("waste_factor", sa.Numeric(7, 5), nullable=False, server_default="0"),
        sa.Column("sort_order", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("notes", sa.Text(), nullable=True),
        sa.ForeignKeyConstraint(["assembly_id"], ["assemblies.id"], name="fk_assembly_components_assembly_id", ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["catalog_item_id"], ["catalog_items.id"], name="fk_assembly_components_catalog_item_id", ondelete="RESTRICT"),
        sa.ForeignKeyConstraint(["labor_unit_id"], ["labor_units.id"], name="fk_assembly_components_labor_unit_id", ondelete="RESTRICT"),
        sa.CheckConstraint("component_type IN ('material','labor')", name="ck_assembly_components_type"),
        sa.CheckConstraint("quantity > 0", name="ck_assembly_components_quantity_positive"),
        sa.CheckConstraint("waste_factor >= 0 AND waste_factor <= 1", name="ck_assembly_components_waste_factor"),
        sa.CheckConstraint("(component_type = 'material' AND catalog_item_id IS NOT NULL AND labor_unit_id IS NULL) OR (component_type = 'labor' AND labor_unit_id IS NOT NULL AND catalog_item_id IS NULL)", name="ck_assembly_components_target"),
    )
    op.create_index("ix_assembly_components_assembly_sort", "assembly_components", ["assembly_id", "sort_order"])


def downgrade() -> None:
    op.drop_index("ix_assembly_components_assembly_sort", table_name="assembly_components")
    op.drop_table("assembly_components")
    op.drop_index("ix_assemblies_name", table_name="assemblies")
    op.drop_table("assemblies")
    op.drop_index("ix_labor_units_active", table_name="labor_units")
    op.drop_table("labor_units")
    op.drop_index("ix_catalog_item_prices_list_item", table_name="catalog_item_prices")
    op.drop_index("ix_catalog_item_prices_item_created", table_name="catalog_item_prices")
    op.drop_table("catalog_item_prices")
    op.drop_index("ix_price_lists_org_effective", table_name="price_lists")
    op.drop_index("ix_price_lists_supplier_effective", table_name="price_lists")
    op.drop_table("price_lists")
    op.drop_index("ix_suppliers_name", table_name="suppliers")
    op.drop_table("suppliers")
    op.drop_index("ix_catalog_items_org_sku", table_name="catalog_items")
    op.drop_index("ix_catalog_items_category_active", table_name="catalog_items")
    op.drop_index("ix_catalog_items_name", table_name="catalog_items")
    op.drop_table("catalog_items")
    op.drop_index("ix_catalog_categories_parent_id", table_name="catalog_categories")
    op.drop_table("catalog_categories")
    op.drop_table("units_of_measure")
