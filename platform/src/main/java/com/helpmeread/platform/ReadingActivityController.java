package com.helpmeread.platform;

import jakarta.validation.Valid;
import jakarta.validation.constraints.Max;
import jakarta.validation.constraints.Min;
import jakarta.validation.constraints.NotBlank;
import jakarta.servlet.http.HttpServletRequest;
import java.security.Principal;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Map;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@RequestMapping("/api/v1")
public class ReadingActivityController {
    private static final ZoneOffset ZONE = ZoneOffset.ofHours(8);
    private static final long HOUR = 3_600_000L;
    private static final Map<String, Integer> FINISHES = Map.of(
            "silver", 0, "gold", 10, "ice", 50, "aurora", 100, "onyx", 300);

    private final LibraryService libraries;
    private final JdbcTemplate jdbc;
    public ReadingActivityController(LibraryService libraries, JdbcTemplate jdbc) {
        this.libraries = libraries;
        this.jdbc = jdbc;
    }

    public record Sample(@Min(1) long endMs, @Min(1) @Max(30000) int elapsedMs,
                         @Min(0) @Max(300) int characters) {}
    public record SelectFinish(@NotBlank String finish, @NotBlank String accountId) {}

    @PostMapping("/documents/{document}/reader/activity")
    @Transactional
    public Object record(HttpServletRequest request, @PathVariable String document, @Valid @RequestBody Sample sample) {
        String userId = SessionAccess.ticket(request).writer();
        long now = System.currentTimeMillis();
        if (sample.endMs() < now - 120000 || sample.endMs() > now + 10000) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "阅读记录时间无效。");
        }
        String library = libraries.lockLibrary(userId);
        libraries.document(userId, document);
        long end = Math.min(now, sample.endMs());
        long start = sample.endMs() - sample.elapsedMs();
        long accepted = 0;
        // Serialize per account and only credit the part not covered by another tab or retry.
        while (start < end) {
            LocalDate day = Instant.ofEpochMilli(start).atOffset(ZONE).toLocalDate();
            long until = Math.min(end, day.plusDays(1).atStartOfDay().toInstant(ZONE).toEpochMilli());
            long latest = jdbc.queryForObject("""
                    SELECT COALESCE(MAX(last_end_ms),0) FROM reading_days WHERE library_id=? AND read_day=?
                    """, Long.class, library, day);
            long duration = until - Math.max(start, latest);
            if (duration > 0) {
                long characters = Math.round((double) sample.characters() * duration / sample.elapsedMs());
                jdbc.update("""
                        INSERT INTO reading_days(library_id,read_day,document_id,elapsed_ms,characters_read,last_end_ms)
                        VALUES (?,?,?,?,?,?)
                        ON DUPLICATE KEY UPDATE elapsed_ms=elapsed_ms+?, characters_read=characters_read+?, last_end_ms=?
                        """, library, day, document, duration, characters, until, duration, characters, until);
                accepted += duration;
            }
            start = until;
        }
        return Map.of("acceptedMs", accepted);
    }

    private long total(String library) {
        return jdbc.queryForObject("SELECT COALESCE(SUM(elapsed_ms),0) FROM reading_days WHERE library_id=?",
                Long.class, library);
    }

    @GetMapping("/me/reader-card")
    public Object card(Principal user) {
        String library = libraries.libraryId(user.getName());
        String finish = jdbc.queryForObject("SELECT card_finish FROM libraries WHERE id=?", String.class, library);
        return ResponseEntity.ok().header("Cache-Control", "private, no-store")
                .body(Map.of("totalMs", total(library), "finish", finish, "hours", FINISHES));
    }

    @PatchMapping("/me/reader-card")
    @Transactional
    public Object select(HttpServletRequest request, @Valid @RequestBody SelectFinish input) {
        String userId = SessionAccess.ticket(request).writer();
        String library = libraries.lockLibrary(userId);
        Integer hours = FINISHES.get(input.finish());
        if (hours == null || hours * HOUR > total(library)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "该款式尚未解锁。");
        }
        if (jdbc.update("UPDATE libraries SET card_finish=? WHERE id=? AND owner_id=?",
                input.finish(), library, input.accountId()) == 0) throw LibraryService.missing();
        return Map.of("finish", input.finish());
    }

    public record Day(String date, long elapsedMs, long characters, long questions, long edits, int documents) {}

    @GetMapping("/me/activity")
    public Object calendar(Principal user, @RequestParam LocalDate from, @RequestParam LocalDate to) {
        if (from.isAfter(to) || to.isAfter(from.plusDays(365))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请选择一年内的日期。");
        }
        String library = libraries.libraryId(user.getName());
        Instant start = from.atStartOfDay().toInstant(ZONE);
        Instant end = to.plusDays(1).atStartOfDay().toInstant(ZONE);
        // The platform's JDBC sessions are UTC. Match the reader's UTC+8 calendar.
        List<Day> results = jdbc.query("""
                SELECT day_key, SUM(ms), SUM(chars_read), SUM(questions), SUM(edits), SUM(docs) FROM (
                    SELECT read_day day_key, elapsed_ms ms, characters_read chars_read, 0 questions, 0 edits, 1 docs
                    FROM reading_days WHERE library_id=? AND read_day BETWEEN ? AND ?
                    UNION ALL
                    SELECT DATE(a.created_at + INTERVAL 8 HOUR), 0, 0, 1, 0, 0
                    FROM documents d JOIN document_versions v ON v.document_id=d.id
                    JOIN reader_parses p ON p.version_id=v.id JOIN reader_answers a ON a.parse_id=p.id
                    WHERE d.library_id=? AND a.created_at>=? AND a.created_at<? AND a.body IS NOT NULL
                    UNION ALL
                    SELECT DATE(v.created_at + INTERVAL 8 HOUR), 0, 0, 0, 1, 0
                    FROM documents d JOIN document_versions v ON v.document_id=d.id
                    WHERE d.library_id=? AND v.created_at>=? AND v.created_at<? AND v.version_no>1
                ) activity GROUP BY day_key ORDER BY day_key
                """, (rs, n) -> new Day(rs.getString(1), rs.getLong(2), rs.getLong(3), rs.getLong(4),
                        rs.getLong(5), rs.getInt(6)), library, from, to, library, start, end, library, start, end);
        return ResponseEntity.ok().header("Cache-Control", "private, no-store").body(results);
    }

    @GetMapping("/me/activity/{day}")
    public Object documents(Principal user, @PathVariable LocalDate day) {
        String library = libraries.libraryId(user.getName());
        return ResponseEntity.ok().header("Cache-Control", "private, no-store").body(jdbc.queryForList("""
                SELECT d.id, d.name, r.elapsed_ms AS elapsedMs FROM reading_days r
                JOIN documents d ON d.id=r.document_id AND d.library_id=r.library_id
                WHERE r.library_id=? AND r.read_day=? ORDER BY r.last_end_ms DESC
                """, library, day));
    }
}
