package com.helpmeread.platform;

import java.text.BreakIterator;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

@Service
public class DocumentHomeInfoService {
    private static final Logger log = LoggerFactory.getLogger(DocumentHomeInfoService.class);
    private static final int SAMPLE_LIMIT = 12_000;
    private static final int SUMMARY_LIMIT = 180;
    private static final Pattern ABSTRACT = Pattern.compile("^(?:摘要|摘 要|abstract)(?:\\s*[:：]\\s*|\\s+|$)", Pattern.CASE_INSENSITIVE);
    private static final Pattern SECTION = Pattern.compile("^(?:关键词|key[ -]?words?|目录|contents|references|参考文献)(?:\\s|[:：]|$)", Pattern.CASE_INSENSITIVE);
    private static final Pattern FILENAME_EXTENSION = Pattern.compile("\\.(pdf|docx|md|markdown)$", Pattern.CASE_INSENSITIVE);
    private static final Pattern TITLE_WORDS = Pattern.compile("[\\p{IsHan}]|[\\p{L}\\p{N}]{3,}");

    private final JdbcTemplate jdbc;

    public DocumentHomeInfoService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    private record Source(long parseId, String title) {}
    private record Sentence(String text, int order, int score) {}
    record Info(String summary, String category) {}

    @Scheduled(fixedDelay = 1_500, initialDelay = 1_500)
    public void fillMissing() {
        fillBatch("DESC", 6);
        fillBatch("ASC", 2);
    }

    private void fillBatch(String order, int limit) {
        var sources = jdbc.query("""
                SELECT v.ready_parse_id, d.name FROM document_versions v
                JOIN documents d ON d.current_version_id = v.id
                LEFT JOIN document_home_info i ON i.parse_id = v.ready_parse_id
                WHERE v.ready_parse_id IS NOT NULL
                  AND (i.parse_id IS NULL OR i.retry_at <= CURRENT_TIMESTAMP(6))
                ORDER BY v.id %s LIMIT ?
                """.formatted(order), (rs, row) -> new Source(rs.getLong(1), rs.getString(2)), limit);
        for (var source : sources) {
            try {
                var paragraphs = jdbc.queryForList("""
                        SELECT LEFT(body, 800) FROM reader_paragraphs
                        WHERE parse_id = ? ORDER BY reading_order LIMIT 48
                        """, String.class, source.parseId());
                Info info = generate(source.title(), paragraphs);
                jdbc.update("""
                        INSERT INTO document_home_info(parse_id, summary, article_category) VALUES (?, ?, ?)
                        ON DUPLICATE KEY UPDATE
                          summary = IF(retry_at IS NULL, summary, ?),
                          article_category = IF(retry_at IS NULL, article_category, ?),
                          retry_at = NULL
                        """, source.parseId(), info.summary(), info.category(), info.summary(), info.category());
            } catch (RuntimeException error) {
                // A deleted snapshot no longer needs metadata or a retry.
                if (Boolean.FALSE.equals(jdbc.queryForObject(
                        "SELECT EXISTS(SELECT 1 FROM reader_parses WHERE id=?)", Boolean.class, source.parseId()))) continue;
                log.warn("Could not generate home metadata for parse {}", source.parseId(), error);
                try {
                    jdbc.update("""
                            INSERT INTO document_home_info(parse_id, retry_at)
                            VALUES (?, DATE_ADD(CURRENT_TIMESTAMP(6), INTERVAL 1 MINUTE))
                            ON DUPLICATE KEY UPDATE retry_at = IF(retry_at IS NULL, NULL,
                                DATE_ADD(CURRENT_TIMESTAMP(6), INTERVAL 1 MINUTE))
                            """, source.parseId());
                } catch (RuntimeException retryError) {
                    log.debug("Could not defer home metadata for parse {}", source.parseId(), retryError);
                }
            }
        }
    }

    static Info generate(String filename, List<String> paragraphs) {
        String title = FILENAME_EXTENSION.matcher(filename).replaceFirst("").strip();
        var titleWords = TITLE_WORDS.matcher(title.toLowerCase(Locale.ROOT)).results().map(match -> match.group()).distinct().toList();
        var sentences = new ArrayList<Sentence>();
        var abstractSentences = new ArrayList<Sentence>();
        var seen = new HashSet<String>();
        var evidence = new StringBuilder(title).append('\n');
        boolean abstractNext = false;
        boolean codeBlock = false;
        int remaining = SAMPLE_LIMIT;
        for (String raw : paragraphs) {
            if (remaining <= 0) break;
            String text = limit(raw, remaining).strip();
            remaining -= length(text);
            if (text.startsWith("```") || text.startsWith("~~~")) {
                codeBlock = !codeBlock;
                continue;
            }
            if (codeBlock || text.isEmpty()) continue;
            if (evidence.length() < 4_000) evidence.append(text).append('\n');
            var label = ABSTRACT.matcher(text);
            boolean explicit = label.find();
            boolean fromAbstract = explicit || abstractNext;
            if (explicit) text = text.substring(label.end()).strip();
            abstractNext = explicit && text.isEmpty();
            if (text.isEmpty() || SECTION.matcher(text).find() || text.equalsIgnoreCase(title)
                    || text.matches("(?i)^(?:https?://\\S+|(?:第\\s*)?\\d+(?:\\s*页)?|.+[.·…]{3,}\\s*\\d+)$")
                    || text.matches("(?s)^(?:[{}<>;].*|(?:import|const|let|def|function)\\s+.*)")) continue;
            var boundaries = BreakIterator.getSentenceInstance(Locale.SIMPLIFIED_CHINESE);
            boundaries.setText(text);
            for (int start = boundaries.first(), end = boundaries.next(); end != BreakIterator.DONE; start = end, end = boundaries.next()) {
                String sentence = text.substring(start, end).replaceAll("\\s+", " ").strip();
                String folded = sentence.toLowerCase(Locale.ROOT);
                if (sentence.codePoints().noneMatch(Character::isLetter) || !seen.add(folded)) continue;
                int score = (int) titleWords.stream().filter(folded::contains).count();
                var candidate = new Sentence(sentence, sentences.size(), score);
                sentences.add(candidate);
                if (fromAbstract) abstractSentences.add(candidate);
            }
        }
        if (sentences.isEmpty()) return new Info(null, null);

        List<Sentence> chosen = abstractSentences.isEmpty()
                ? sentences.stream().sorted(Comparator.comparingInt(Sentence::score).reversed()
                        .thenComparingInt(Sentence::order)).limit(3).sorted(Comparator.comparingInt(Sentence::order)).toList()
                : abstractSentences.stream().limit(3).toList();
        var summary = new StringBuilder();
        for (var sentence : chosen) {
            int available = SUMMARY_LIMIT - length(summary.toString());
            if (summary.isEmpty()) {
                summary.append(trimSentence(sentence.text(), available));
            } else if (length(sentence.text()) + 1 <= available) {
                summary.append(' ').append(sentence.text());
            }
        }
        return new Info(summary.toString(), category(title, evidence.toString()));
    }

    private static String category(String title, String evidence) {
        String lowerTitle = title.toLowerCase(Locale.ROOT);
        String lower = evidence.toLowerCase(Locale.ROOT);
        if (lowerTitle.matches(".*(?:论文|\\bthesis\\b).*")
                || (lower.matches("(?s).*(?:摘要|abstract).*") && lower.matches("(?s).*(?:关键词|key[ -]?words).*"))) return "论文";
        if (lowerTitle.matches(".*(?:教程|指南|tutorial|guide).*")
                || (lower.matches("(?s).*(?:步骤|\\bstep\\b).*") && lower.matches("(?s).*(?:示例|example).*"))) return "教程";
        if (lowerTitle.matches(".*(?:笔记|\\bnotes?\\b).*")) return "笔记";
        if (lowerTitle.matches(".*(?:报告|\\breport\\b).*")) return "报告";
        return "文章";
    }

    private static int length(String text) {
        return text.codePointCount(0, text.length());
    }

    private static String limit(String text, int max) {
        return length(text) <= max ? text : text.substring(0, text.offsetByCodePoints(0, max));
    }

    private static String trimSentence(String text, int max) {
        if (length(text) <= max) return text;
        String prefix = limit(text, max - 1);
        int boundary = Math.max(prefix.lastIndexOf(' '), Math.max(prefix.lastIndexOf('，'), prefix.lastIndexOf('；')));
        if (boundary >= prefix.length() * 0.7) prefix = prefix.substring(0, boundary).stripTrailing();
        return prefix + "…";
    }
}
