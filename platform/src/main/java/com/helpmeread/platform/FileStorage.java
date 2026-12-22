package com.helpmeread.platform;

import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.DigestInputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.Locale;
import java.util.UUID;
import java.util.zip.ZipFile;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;

@Component
public class FileStorage {
    private static final Logger log = LoggerFactory.getLogger(FileStorage.class);
    private final Path directory;

    private final DeletionLedger ledger;

    public FileStorage(DeletionLedger ledger) {
        this.ledger = ledger;
        this.directory = ledger.storage;
    }

    public record StoredFile(String key, String name, String format, long size, String sha256) {}

    public StoredFile store(MultipartFile file) throws IOException {
        return store(file, null);
    }

    public StoredFile storeMarkdown(MultipartFile file) throws IOException {
        return store(file, "md");
    }

    private StoredFile store(MultipartFile file, String knownFormat) throws IOException {
        String name = file.getOriginalFilename();
        if (name == null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "文件名为空。");
        name = name.replace('\\', '/');
        name = name.substring(name.lastIndexOf('/') + 1).strip();
        if (name.isEmpty() || name.length() > 255 || name.chars().anyMatch(Character::isISOControl)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "文件名无效。");
        }
        String extension = name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT);
        String format = knownFormat != null ? knownFormat : extension.equals("markdown") ? "md" : extension;
        if (!java.util.Set.of("pdf", "md", "docx").contains(format)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请选择 PDF、Markdown 或 DOCX 文件。");
        }
        String key = UUID.randomUUID().toString();
        ledger.mounts();
        Path temporary = Files.createTempFile(directory, "upload-", ".tmp");
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            try (var input = new DigestInputStream(file.getInputStream(), digest)) {
                Files.copy(input, temporary, StandardCopyOption.REPLACE_EXISTING);
            }
            validate(temporary, format);
            long size = Files.size(temporary);
            Files.move(temporary, path(key), StandardCopyOption.ATOMIC_MOVE);
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override
                public void afterCompletion(int status) {
                    if (status == STATUS_ROLLED_BACK) remove(key);
                }
            });
            return new StoredFile(key, name, format, size, HexFormat.of().formatHex(digest.digest()));
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        } finally {
            Files.deleteIfExists(temporary);
        }
    }

    private void validate(Path file, String format) throws IOException {
        boolean valid;
        if (format.equals("pdf")) {
            try (var input = Files.newInputStream(file)) {
                valid = new String(input.readNBytes(5), StandardCharsets.US_ASCII).equals("%PDF-");
            }
        } else if (format.equals("docx")) {
            try (var zip = new ZipFile(file.toFile())) {
                valid = zip.getEntry("[Content_Types].xml") != null && zip.getEntry("word/document.xml") != null;
            } catch (IOException error) {
                valid = false;
            }
        } else {
            var decoder = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT);
            try (var reader = new InputStreamReader(Files.newInputStream(file), decoder)) {
                char[] buffer = new char[8192];
                int count;
                while ((count = reader.read(buffer)) != -1) {
                    for (int i = 0; i < count; i++) {
                        if (buffer[i] == 0) throw new IOException("Binary content");
                    }
                }
                valid = true;
            } catch (IOException error) {
                valid = false;
            }
        }
        if (!valid) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "文件内容与格式不符。");
    }

    public Path path(String key) {
        return directory.resolve(UUID.fromString(key).toString());
    }

    private void remove(String key) {
        try {
            ledger.remove(key);
        } catch (IOException | IllegalStateException error) {
            log.warn("Rollback file cleanup failed. Run the storage audit");
        }
    }
}
