CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  name_key TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
) STRICT;

CREATE TABLE documents (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  parent_id TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('folder','sheet','memo')),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  name_key TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK(version >= 1),
  body_json TEXT NOT NULL CHECK(json_valid(body_json) AND json_type(body_json)='object'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  UNIQUE(project_id,id),
  FOREIGN KEY(project_id,parent_id) REFERENCES documents(project_id,id) ON DELETE RESTRICT,
  CHECK(parent_id IS NULL OR parent_id<>id),
  CHECK(kind<>'folder' OR body_json='{}')
) STRICT;
CREATE UNIQUE INDEX doc_siblings ON documents(project_id,coalesce(parent_id,''),name_key)
  WHERE deleted_at IS NULL;
CREATE INDEX doc_children ON documents(project_id,parent_id,deleted_at);

CREATE TABLE ai_tables (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  sheet_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  name_key TEXT NOT NULL,
  range_a1 TEXT NOT NULL,
  layout_type TEXT NOT NULL CHECK(layout_type IN ('raw_grid','column_header','row_header','key_value')),
  spec_json TEXT NOT NULL CHECK(json_valid(spec_json) AND json_type(spec_json)='object'),
  attempted_version INTEGER NOT NULL CHECK(attempted_version >= 1),
  good_version INTEGER,
  result_json TEXT CHECK(result_json IS NULL OR
    (json_valid(result_json) AND json_type(result_json)='object')),
  error_code TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE(document_id,name_key),
  CHECK((good_version IS NULL AND result_json IS NULL) OR
    (good_version IS NOT NULL AND good_version BETWEEN 1 AND attempted_version
      AND result_json IS NOT NULL)),
  CHECK((error_code IS NULL AND good_version IS NOT NULL AND good_version=attempted_version)
     OR (error_code IS NOT NULL AND (good_version IS NULL OR good_version<attempted_version)))
) STRICT;
CREATE INDEX tbl_sheet ON ai_tables(document_id,sheet_id);

CREATE TABLE attachments (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK(media_type IN ('image/png','image/jpeg')),
  size_bytes INTEGER NOT NULL CHECK(size_bytes>0),
  sha256 TEXT NOT NULL CHECK(length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL,
  UNIQUE(document_id,sha256)
) STRICT;

CREATE TABLE revisions (
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL CHECK(version>=1),
  snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)
    AND json_type(snapshot_json)='object'),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(document_id,version)
) STRICT;
CREATE INDEX rev_time ON revisions(created_at);

CREATE TRIGGER doc_insert_parent BEFORE INSERT ON documents
WHEN NEW.parent_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'INVALID_PARENT') WHERE NOT EXISTS (
    SELECT 1 FROM documents WHERE id=NEW.parent_id AND project_id=NEW.project_id
      AND kind='folder' AND deleted_at IS NULL);
END;
CREATE TRIGGER doc_move BEFORE UPDATE ON documents
BEGIN
  SELECT RAISE(ABORT,'IMMUTABLE') WHERE NEW.id<>OLD.id
    OR NEW.kind<>OLD.kind OR NEW.project_id<>OLD.project_id;
  SELECT RAISE(ABORT,'INVALID_PARENT') WHERE NEW.parent_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM documents WHERE id=NEW.parent_id AND project_id=NEW.project_id
      AND kind='folder' AND deleted_at IS NULL);
  SELECT RAISE(ABORT,'CYCLE') WHERE EXISTS (
    WITH RECURSIVE chain(id) AS (
      SELECT NEW.parent_id
      UNION
      SELECT d.parent_id FROM documents d JOIN chain c ON d.id=c.id
    ) SELECT 1 FROM chain WHERE id=NEW.id);
  SELECT RAISE(ABORT,'NOT_EMPTY') WHERE NEW.deleted_at IS NOT NULL AND EXISTS (
    SELECT 1 FROM documents WHERE parent_id=NEW.id AND deleted_at IS NULL);
END;
CREATE TRIGGER tbl_owner BEFORE INSERT ON ai_tables
BEGIN
  SELECT RAISE(ABORT,'INVALID_SHEET') WHERE NOT EXISTS (
    SELECT 1 FROM documents WHERE id=NEW.document_id AND kind='sheet' AND deleted_at IS NULL);
END;
CREATE TRIGGER tbl_owner_fixed BEFORE UPDATE OF document_id ON ai_tables
WHEN NEW.document_id<>OLD.document_id
BEGIN
  SELECT RAISE(ABORT,'IMMUTABLE');
END;
