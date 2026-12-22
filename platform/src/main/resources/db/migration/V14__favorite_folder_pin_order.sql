ALTER TABLE favorite_folders ADD COLUMN pinned_at TIMESTAMP(6) NULL;

UPDATE favorite_folders SET pinned_at = created_at WHERE starred = TRUE;
