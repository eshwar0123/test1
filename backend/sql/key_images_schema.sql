-- Key images captured from the viewer and attached to a case's report.
-- Load with (AWS): PGHOST=localhost PGPORT=5432 PGUSER=genphase PGDATABASE=onix_db psql -f sql/key_images_schema.sql

CREATE TABLE IF NOT EXISTS radiology_schema.report_key_images (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    case_id          TEXT        NOT NULL,                 -- e.g. GENRAD-SUB-451171 (matches rad_scans.case_id)
    radiologist_id   TEXT,                                 -- who captured it
    s3_key           TEXT        NOT NULL,                 -- uploads/key-images/<case_id>/<id>.png
    caption          TEXT        NOT NULL DEFAULT '',      -- "Image 1" is auto-generated when empty
    order_index      INTEGER     NOT NULL DEFAULT 0,       -- display order in the report
    series_desc      TEXT,                                 -- e.g. "SPINE Cervical AP"
    instance_index   INTEGER,                              -- slice number at capture time
    viewer_kind      TEXT        NOT NULL DEFAULT 'dicom', -- 'dicom' | 'nifti' | 'mpr'
    width            INTEGER,
    height           INTEGER,
    status           TEXT        NOT NULL DEFAULT 'draft', -- 'draft' | 'confirmed'
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at       TIMESTAMPTZ                           -- soft delete; NULL = live
);

CREATE INDEX IF NOT EXISTS idx_report_key_images_case
    ON radiology_schema.report_key_images (case_id, order_index)
    WHERE deleted_at IS NULL;

-- No FK to rad_scans on purpose: bulk-upload cases that are not promoted to
-- rad_scans would otherwise fail the insert silently (same issue as reports.case_id).
