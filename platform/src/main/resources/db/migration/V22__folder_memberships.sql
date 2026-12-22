ALTER TABLE folders ADD COLUMN starred BOOLEAN NOT NULL DEFAULT FALSE,
                    ADD COLUMN pinned_at TIMESTAMP(6) NULL;

CREATE TABLE folder_documents (
    library_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    folder_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    document_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    added_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (library_id, folder_id, document_id),
    INDEX memberships_by_document (library_id, document_id, added_at),
    FOREIGN KEY (library_id, folder_id) REFERENCES folders(library_id, id) ON DELETE CASCADE,
    FOREIGN KEY (library_id, document_id) REFERENCES documents(library_id, id) ON DELETE CASCADE
) ENGINE=InnoDB;
