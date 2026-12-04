-- Migration 012: vulnerability library (NVD CVE feed), rule→CVE links, and
-- tracking for library updates (STIG compilation zips and NVD feeds).

-- One row per CVE from the NVD JSON 2.0 feeds. Only the fields STIGMA shows
-- are kept; CPE configurations are not stored.
CREATE TABLE IF NOT EXISTS cve (
  cveId           VARCHAR(32)  NOT NULL,
  published       DATETIME     NULL,
  lastModified    DATETIME     NULL,
  vulnStatus      VARCHAR(64)  NULL,
  description     TEXT         NULL,
  cvssVersion     VARCHAR(8)   NULL,
  baseScore       DECIMAL(3,1) NULL,
  baseSeverity    VARCHAR(16)  NULL,
  vectorString    VARCHAR(255) NULL,
  cwes            JSON         NULL,
  refs            JSON         NULL,
  kevDateAdded    DATE         NULL,
  kevDueDate      DATE         NULL,
  kevName         VARCHAR(512) NULL,
  kevAction       TEXT         NULL,
  PRIMARY KEY (cveId),
  KEY idx_cve_severity (baseSeverity),
  KEY idx_cve_published (published),
  KEY idx_cve_kev (kevDateAdded)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- CVE IDs cited in a STIG rule's text (title, discussion, check, fix).
-- Keyed by ruleId text, not rgrId, because rule rows are replaced on re-import.
-- The CVE does not have to be in the cve table (NVD may not be loaded yet).
CREATE TABLE IF NOT EXISTS rule_cve (
  ruleId  VARCHAR(255) COLLATE utf8mb4_0900_as_cs NOT NULL,
  cveId   VARCHAR(32)  NOT NULL,
  PRIMARY KEY (ruleId, cveId),
  KEY idx_rulecve_cve (cveId)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One row per library update run (upload, manual online check, or schedule).
CREATE TABLE IF NOT EXISTS library_update_run (
  runId       BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  source      ENUM('stig-compilation','nvd','cve-links') NOT NULL,
  `trigger`   ENUM('upload','online','schedule','manual') NOT NULL,
  status      ENUM('running','completed','failed','skipped') NOT NULL DEFAULT 'running',
  startedBy   VARCHAR(255) NULL,
  startedAt   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finishedAt  DATETIME(3)  NULL,
  message     TEXT         NULL,
  summary     JSON         NULL,
  PRIMARY KEY (runId),
  KEY idx_lur_source_started (source, startedAt)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Last state seen per online feed file, so unchanged files are not re-imported.
--   feedKey: 'stig-compilation' or 'nvd:<feed>' e.g. 'nvd:2024', 'nvd:modified'
CREATE TABLE IF NOT EXISTS library_feed_state (
  feedKey      VARCHAR(64)  NOT NULL,
  version      VARCHAR(512) NULL,   -- zip file name, or NVD .meta sha256
  importedAt   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (feedKey)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
