package com.helpmeread.platform;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;
import java.util.Map;
import java.util.Set;
import org.springframework.jdbc.support.GeneratedKeyHolder;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Service
public class ReaderConversationService {
    private static final int RECENT_TURNS = 5;
    private static final int PENDING_TURNS = 2;
    private static final int COMPACTION_BATCH = 24;
    private static final int SUMMARY_LIMIT = 2800;

    private static final String MEMBER = """
             AND (a.thread_id=? OR EXISTS (SELECT 1 FROM reader_thread_history h
                  WHERE h.thread_id=? AND h.answer_id=a.id))
            """;
    private static final String TURNS = """
            SELECT a.id,a.question,a.body,a.quoted_text,
                   (SELECT LEFT(c.quoted_text,160) FROM reader_citations c WHERE c.answer_id=a.id
                    ORDER BY c.source_no LIMIT 1) AS evidence_hint
            FROM reader_answers a
            JOIN reader_parses p ON p.id=a.parse_id
            WHERE p.version_id=? AND a.question IS NOT NULL AND a.body IS NOT NULL
            """ + MEMBER;

    record Turn(@com.fasterxml.jackson.annotation.JsonIgnore long id, String question, String answer, String quote, String evidence_hint) {}
    record SavedTurn(long id, Turn text) {}
    private record Memory(long through, String summary) {}

    record Window(String summary, List<Turn> history, List<Turn> older, long base, Long candidate) {
        void writeTo(Map<String, Object> payload) {
            payload.put("history", history);
            if (!summary.isEmpty()) payload.put("memory_summary", summary);
            if (!older.isEmpty()) payload.put("older_history", older);
        }
    }

    private final JdbcTemplate jdbc;

    public ReaderConversationService(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    record Scope(long version, long thread) {}
    public record Rename(long parse_id, String title) {}
    public record Create(long parse_id, Long parent_id, Long fork_answer_id) {}
    public record ThreadInfo(long id, Long parent_id, Long fork_answer_id, List<Long> inherited) {}
    public record Preferences(String proficiency, String style, String detail) {}

    Scope scope(long version, long thread) {
        if (thread != 0 && jdbc.queryForList("SELECT id FROM reader_threads WHERE id=? AND version_id=?",
                Long.class, thread, version).isEmpty()) throw LibraryService.missing();
        return new Scope(version, thread);
    }

    Map<Long,String> titles(long version) {
        var result = new java.util.HashMap<Long,String>();
        jdbc.query("SELECT thread_id,title FROM reader_thread_titles WHERE version_id=?",
                rs -> { result.put(rs.getLong(1), rs.getString(2)); }, version);
        return result;
    }

    Map<Long,String> topics(long version) {
        var result = new java.util.HashMap<Long,String>();
        jdbc.query("SELECT thread_id,title FROM reader_thread_topics WHERE version_id=?",
                rs -> { result.put(rs.getLong(1), rs.getString(2)); }, version);
        return result;
    }

    String existingTitle(Scope scope) {
        return jdbc.queryForList("""
                SELECT title FROM reader_thread_titles WHERE version_id=? AND thread_id=?
                UNION ALL SELECT title FROM reader_thread_topics WHERE version_id=? AND thread_id=?
                """, String.class, scope.version(), scope.thread(), scope.version(), scope.thread())
                .stream().findFirst().orElse("");
    }

    List<SavedTurn> titleTurns(Scope scope) {
        return turns(scope, 0, Long.MAX_VALUE, 4, true).reversed();
    }

    // Recheck membership after the model call under the same lock as rename and delete.
    String saveTopic(Scope scope, List<SavedTurn> basis, String topic) {
        var existing = existingTitle(scope);
        if (!existing.isEmpty()) return existing;
        if (!basis.equals(titleTurns(scope))) return "";
        // An inherited-only preview should not fix the title of a future discussion.
        boolean inherited = jdbc.queryForObject("SELECT thread_id FROM reader_answers WHERE id=?", Long.class,
                basis.getLast().id()) != scope.thread();
        jdbc.update("INSERT INTO reader_thread_topics(version_id,thread_id,title,inherited_only) VALUES (?,?,?,?)",
                scope.version(), scope.thread(), topic, inherited);
        return topic;
    }

    void clearInheritedTopic(Scope scope) {
        if (scope.thread() != 0)
            jdbc.update("DELETE FROM reader_thread_topics WHERE version_id=? AND thread_id=? AND inherited_only",
                    scope.version(), scope.thread());
    }

    private void clearTopic(Scope scope) {
        jdbc.update("DELETE FROM reader_thread_topics WHERE version_id=? AND thread_id=?", scope.version(), scope.thread());
    }

    String rename(Scope scope, String title) {
        if (title == null || title.isBlank() || title.strip().length() > 80 ||
                title.strip().chars().anyMatch(Character::isISOControl))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请输入 1 到 80 个字符的对话名称。");
        title = title.strip();
        clearTopic(scope);
        jdbc.update("""
                INSERT INTO reader_thread_titles(version_id,thread_id,title) VALUES (?,?,?)
                ON DUPLICATE KEY UPDATE title=?
                """, scope.version(), scope.thread(), title, title);
        return title;
    }

    // Locked by ReaderService. Inherited answers keep their original IDs and citation anchors.
    void remove(Scope scope, long lastAnswer) {
        long version = scope.version(), thread = scope.thread();
        var latest = jdbc.queryForObject("""
                SELECT COALESCE(MAX(a.id),0) FROM reader_answers a JOIN reader_parses p ON p.id=a.parse_id
                WHERE p.version_id=? AND a.thread_id=? AND a.body IS NOT NULL
                """, Long.class, version, thread);
        if (latest == null || latest != lastAnswer)
            throw new ResponseStatusException(HttpStatus.CONFLICT, "对话已更新，请刷新后再删除。");
        clearTopic(scope);
        jdbc.update("DELETE FROM reader_thread_titles WHERE version_id=? AND thread_id=?", version, thread);
        jdbc.update("DELETE FROM reader_conversation_memory WHERE version_id=? AND thread_id=?", version, thread);
        jdbc.update("UPDATE reader_threads SET parent_id=NULL WHERE version_id=? AND parent_id=?", version, thread);
        if (thread != 0) jdbc.update("DELETE FROM reader_threads WHERE version_id=? AND id=?", version, thread);
        // -1 is never a selectable thread. Only branches with explicit membership may see these turns.
        jdbc.update("""
                UPDATE reader_answers a JOIN reader_parses p ON p.id=a.parse_id SET a.thread_id=-1
                WHERE p.version_id=? AND a.thread_id=? AND a.body IS NOT NULL
                """, version, thread);
        jdbc.update("""
                DELETE a FROM reader_answers a JOIN reader_parses p ON p.id=a.parse_id
                LEFT JOIN reader_thread_history h ON h.answer_id=a.id
                WHERE p.version_id=? AND a.thread_id=-1 AND h.answer_id IS NULL
                """, version);
    }

    void validateParent(Scope scope, Long through, List<Long> explicit) {
        scope(scope.version(), scope.thread());
        if (through != null) turn(scope, through);
        if (explicit != null) for (long id : explicit) turn(scope, id);
    }

    List<ThreadInfo> threads(long version) {
        var inherited = new java.util.HashMap<Long, List<Long>>();
        jdbc.query("""
                SELECT h.thread_id,h.answer_id FROM reader_thread_history h
                JOIN reader_threads t ON t.id=h.thread_id WHERE t.version_id=?
                """, rs -> { inherited.computeIfAbsent(rs.getLong(1), k -> new ArrayList<>()).add(rs.getLong(2)); }, version);
        return jdbc.query("SELECT id,parent_id,fork_answer_id FROM reader_threads WHERE version_id=? ORDER BY id",
                (rs,n) -> new ThreadInfo(rs.getLong(1), rs.getObject(2,Long.class), rs.getObject(3,Long.class),
                        inherited.getOrDefault(rs.getLong(1), List.of())), version);
    }

    // ReaderService holds the document lock. The snapshot includes any inherited prefix of the parent.
    ThreadInfo create(long version, Create input) {
        if ((input.parent_id()==null) != (input.fork_answer_id()==null)) throw invalid();
        if (input.parent_id()!=null) {
            if (input.fork_answer_id() <= 0) throw invalid();
            turn(scope(version, input.parent_id()), input.fork_answer_id());
        }
        var keys = new GeneratedKeyHolder();
        jdbc.update(connection -> {
            var stmt = connection.prepareStatement("INSERT INTO reader_threads(version_id,parent_id,fork_answer_id) VALUES (?,?,?)",
                    java.sql.Statement.RETURN_GENERATED_KEYS);
            stmt.setLong(1, version);
            stmt.setObject(2, input.parent_id());
            stmt.setObject(3, input.fork_answer_id());
            return stmt;
        }, keys);
        long id = keys.getKey().longValue();
        if (input.parent_id()!=null) {
            jdbc.update("""
                    INSERT INTO reader_thread_history(thread_id,answer_id)
                    SELECT ?,a.id FROM reader_answers a JOIN reader_parses p ON p.id=a.parse_id
                    LEFT JOIN reader_thread_history h ON h.thread_id=? AND h.answer_id=a.id
                    WHERE p.version_id=? AND a.id<=? AND a.question IS NOT NULL AND a.body IS NOT NULL
                    AND (a.thread_id=? OR h.answer_id IS NOT NULL)
                    """, id, input.parent_id(), version, input.fork_answer_id(), input.parent_id());
        }
        return new ThreadInfo(id, input.parent_id(), input.fork_answer_id(),
                jdbc.queryForList("SELECT answer_id FROM reader_thread_history WHERE thread_id=?", Long.class, id));
    }

    public record Profile(Preferences learning, String preferred_name, long revision) {}
    public record LearningInput(String proficiency, String style, String detail, String preferred_name, Long revision) {}

    Profile profile(String userId) {
        return jdbc.query("""
                SELECT proficiency,style,detail,preferred_name,revision
                FROM reader_learning_preferences p JOIN users u ON u.id=p.user_id WHERE u.id=? AND u.account_state='active'
                """, (rs,n) -> new Profile(new Preferences(rs.getString(1),rs.getString(2),rs.getString(3)),
                        rs.getString(4),rs.getLong(5)), userId).stream().findFirst()
                .orElse(new Profile(new Preferences("auto","auto","auto"), null, 0));
    }

    private static void validate(Preferences prefs, String name) {
        if (prefs.proficiency()==null || prefs.style()==null || prefs.detail()==null ||
                !Set.of("auto","beginner","intermediate","advanced").contains(prefs.proficiency()) ||
                !Set.of("auto","example","analogy","steps").contains(prefs.style()) ||
                !Set.of("auto","brief","detailed").contains(prefs.detail()) ||
                (name!=null && !name.isEmpty() && (!name.equals(name.strip()) ||
                    !name.matches("[\\p{L}\\p{M}\\p{N} ·.'’_-]{1,40}") || name.codePoints().noneMatch(Character::isLetter))))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "请检查学习偏好或称呼，称呼最多 40 个字符。");
    }

    // Called inside the preference or answer transaction. A delayed answer must not undo a later correction.
    private Profile writeProfile(String userId, Preferences prefs, String name, Long expected) {
        validate(prefs, name);
        var user = jdbc.queryForObject("SELECT id FROM users WHERE id=? AND account_state='active' FOR UPDATE", String.class, userId);
        jdbc.update("""
                INSERT INTO reader_learning_preferences(user_id,proficiency,style,detail)
                VALUES (?, 'auto','auto','auto') ON DUPLICATE KEY UPDATE revision=revision
                """, user);
        int changed = jdbc.update("""
                UPDATE reader_learning_preferences SET proficiency=?,style=?,detail=?,
                    preferred_name=COALESCE(?,preferred_name),revision=revision+1
                WHERE user_id=? AND (? IS NULL OR revision=?)
                """, prefs.proficiency(),prefs.style(),prefs.detail(),name,user,expected,expected);
        if (changed != 1)
            throw new ResponseStatusException(HttpStatus.CONFLICT, "学习偏好已更新，请刷新后重试。");
        return profile(userId);
    }

    Object updatePreferences(String userId, LearningInput input) {
        var prefs = new Preferences(input.proficiency(), input.style(), input.detail());
        // Legacy clients only update the three presentation fields and expect them back.
        if (input.revision()==null && input.preferred_name()!=null) throw invalid();
        Profile saved = writeProfile(userId, prefs, input.preferred_name(), input.revision());
        return input.revision()==null ? saved.learning() : saved;
    }

    Profile applyProfile(String userId, Profile before, String question, Object value) {
        if (!(value instanceof Map<?,?> updates) || updates.isEmpty() || question==null) return null;
        var prefs = before.learning();
        String name = updates.get("preferred_name") instanceof String s ? s : null;
        if (name!=null && !question.contains(name)) throw invalid();
        return writeProfile(userId, new Preferences(
                updates.get("proficiency") instanceof String a ? a : prefs.proficiency(),
                updates.get("style") instanceof String b ? b : prefs.style(),
                updates.get("detail") instanceof String c ? c : prefs.detail()), name, before.revision());
    }

    // Only fill unused slots in the existing seven-turn wire format. Search the same
    // version, branch and snapshot as the recent window, never a later head.
    private static final Pattern TERM = Pattern.compile("[a-z][a-z0-9_.-]{2,}|[一-鿿]{2,}");
    private void addMatches(Scope scope, String question, long before, int slots, List<Turn> history) {
        if (slots < 1 || before < 1 || question == null || question.length() > 1000) return;
        var terms = new HashSet<String>();
        var matcher = TERM.matcher(question.toLowerCase(Locale.ROOT));
        while (matcher.find() && terms.size() < 64) {
            var word = matcher.group();
            if (word.charAt(0) < 128) terms.add(word);
            else for (int i = 0; i < word.length()-1 && terms.size() < 64; i++)
                terms.add(word.substring(i, i+2));
        }
        terms.removeAll(Set.of("这个", "那个", "之前", "前面", "还是", "理解", "用户", "怎么", "什么", "为什么", "为什", "一下", "可以"));
        if (terms.isEmpty()) return;
        for (var saved : turns(scope, 0, before, 64, true)) {
            var turn = saved.text();
            var text = (turn.question()+" "+turn.quote()+" "+turn.answer()).toLowerCase(Locale.ROOT);
            if (terms.stream().anyMatch(text::contains)) {
                history.addFirst(turn);
                if (--slots == 0) break;
            }
        }
    }

    // Both reads and the saved watermark must come from the same database snapshot.
    @Transactional(readOnly = true)
    public Window window(Scope scope, List<Long> explicitIds, Long through, String question) {
        if (explicitIds != null) {
            if (through != null || explicitIds.size() > RECENT_TURNS || explicitIds.stream().anyMatch(id -> id == null || id <= 0)
                    || new HashSet<>(explicitIds).size() != explicitIds.size()) throw invalid();
            return new Window("", explicitIds.stream().map(id -> turn(scope, id).text()).toList(), List.of(), 0, null);
        }
        if (through != null && through <= 0) throw invalid();

        var recent = turns(scope, 0, through == null ? Long.MAX_VALUE : through, RECENT_TURNS, true).reversed();
        if (through != null && (recent.isEmpty() || recent.getLast().id() != through)) throw LibraryService.missing();
        if (recent.isEmpty()) return new Window("", List.of(), List.of(), 0, null);
        long recentStart = recent.getFirst().id();
        var memory = jdbc.query("""
                SELECT through_answer_id,summary FROM reader_conversation_memory
                WHERE version_id=? AND thread_id=? AND through_answer_id<?
                """, (rs, n) -> new Memory(rs.getLong("through_answer_id"), rs.getString("summary")), scope.version(), scope.thread(), recentStart)
                .stream().findFirst().orElse(new Memory(0, ""));

        var older = turns(scope, memory.through(), recentStart - 1, COMPACTION_BATCH, false);
        var history = new ArrayList<Turn>();
        if (older.size() <= PENDING_TURNS) {
            if (memory.through() > 0)
                addMatches(scope, question, memory.through(), PENDING_TURNS - older.size(), history);
            older.forEach(row -> history.add(row.text()));
            recent.forEach(row -> history.add(row.text()));
            return new Window(memory.summary(), history, List.of(), memory.through(), null);
        }

        long compactThrough = older.getLast().id();
        // During initial catch-up, retain the closest uncompressed turns as well.
        if (older.size() == COMPACTION_BATCH) {
            turns(scope, compactThrough, recentStart - 1, PENDING_TURNS, true).reversed()
                    .forEach(row -> history.add(row.text()));
        }
        addMatches(scope, question, compactThrough, PENDING_TURNS - history.size(), history);
        recent.forEach(row -> history.add(row.text()));
        // The UI pins the last answer it saw. Only the current head may advance shared memory.
        boolean atHead = through == null || turns(scope, through, Long.MAX_VALUE, 1, false).isEmpty();
        return new Window(memory.summary(), history, older.stream().map(SavedTurn::text).toList(),
                memory.through(), atHead ? compactThrough : null);
    }

    // The caller holds the document lock. A stale concurrent answer cannot replace a newer checkpoint.
    public void save(Scope scope, Window window, Object output) {
        if (window.candidate() == null || !(output instanceof String summary) || summary.isBlank()
                || summary.length() > SUMMARY_LIMIT) return;
        if (window.base() == 0) {
            var count = jdbc.queryForObject("SELECT COUNT(*) FROM (" + TURNS + " AND a.id<=?) remaining",
                    Long.class, scope.version(), scope.thread(), scope.thread(), window.candidate());
            if (count == null || count != window.older().size()) return;
            jdbc.update("""
                    INSERT INTO reader_conversation_memory(version_id,thread_id,through_answer_id,summary) VALUES (?,?,?,?)
                    ON DUPLICATE KEY UPDATE through_answer_id=through_answer_id
                    """, scope.version(), scope.thread(), window.candidate(), summary);
        } else {
            jdbc.update("""
                    UPDATE reader_conversation_memory SET through_answer_id=?,summary=?
                    WHERE version_id=? AND thread_id=? AND through_answer_id=?
                    """, window.candidate(), summary, scope.version(), scope.thread(), window.base());
        }
    }

    private SavedTurn turn(Scope scope, long id) {
        return turns(scope, id - 1, id, 1, false).stream().findFirst().orElseThrow(LibraryService::missing);
    }

    private List<SavedTurn> turns(Scope scope, long after, long through, int limit, boolean newestFirst) {
        return jdbc.query(TURNS + " AND a.id>? AND a.id<=? ORDER BY a.id " + (newestFirst ? "DESC" : "ASC") + " LIMIT ?",
                (rs, n) -> new SavedTurn(rs.getLong("id"), new Turn(rs.getLong("id"),
                        ReaderService.excerpt(rs.getString("question"), 1000),
                        ReaderService.excerpt(rs.getString("body"), newestFirst ? 1200 : 650),
                        ReaderService.excerpt(rs.getString("quoted_text"), newestFirst ? 300 : 160),
                        ReaderService.excerpt(rs.getString("evidence_hint"), 160))),
                scope.version(), scope.thread(), scope.thread(), after, through, limit);
    }

    private static ResponseStatusException invalid() {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, "对话上下文无效。");
    }
}
