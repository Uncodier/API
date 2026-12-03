BEGIN;
-- A bounded preview cache, not a second document history. File deletion cascades.
CREATE TABLE public.cloud_file_screenshots (
  file_id uuid NOT NULL,
  version integer NOT NULL,
  viewport text NOT NULL CHECK (viewport IN ('desktop', 'mobile')),
  jpeg bytea NOT NULL CHECK (octet_length(jpeg) BETWEEN 4 AND 524288),
  digest text NOT NULL CHECK (digest = encode(sha256(jpeg), 'hex')),
  PRIMARY KEY (file_id, viewport),
  FOREIGN KEY (file_id, version) REFERENCES public.cloud_file_revisions(file_id, version) ON DELETE CASCADE
);
ALTER TABLE public.cloud_file_screenshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.cloud_file_screenshots FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON public.cloud_file_screenshots TO service_role;
COMMIT;