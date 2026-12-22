CREATE TABLE favorite_folders (
    id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    library_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    name VARCHAR(100) NOT NULL,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    UNIQUE (library_id, id),
    UNIQUE (library_id, name),
    FOREIGN KEY (library_id) REFERENCES libraries(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

ALTER TABLE documents ADD UNIQUE KEY documents_by_library_and_id (library_id, id);

CREATE TABLE document_favorites (
    document_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    library_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    folder_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin,
    saved_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    INDEX favorites_by_library (library_id, saved_at, document_id),
    INDEX favorites_by_folder (library_id, folder_id, saved_at, document_id),
    FOREIGN KEY (library_id, document_id) REFERENCES documents(library_id, id) ON DELETE CASCADE,
    FOREIGN KEY (library_id, folder_id) REFERENCES favorite_folders(library_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;
