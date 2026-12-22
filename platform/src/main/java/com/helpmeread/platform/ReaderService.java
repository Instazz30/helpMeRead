package com.helpmeread.platform;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.regex.Pattern;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.GeneratedKeyHolder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.multipart.MultipartFile;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

@Service
public class ReaderService {
    public record Part(int page_no, int item_no, int start16, int end16) {}
    public record Mark(int page_no, int item_no, int start16, int end16, String color, String stroke) {
        boolean follows(Mark prior) {
            if (page_no != prior.page_no) return page_no > prior.page_no;
            if (item_no != prior.item_no) return item_no > prior.item_no;
            return start16 >= prior.end16;
        }
    }
    public record Note(String id, String text, List<Part> parts) {}
    public record HighlightEdit(long parse_id, long revision, List<Mark> marks, List<Note> notes) {}
    private static final Set<String> MARK_COLORS = Set.of("yellow", "green", "blue", "purple", "pink", "orange");
    public record ReadingPoint(long parse_id, int page_no, Integer item_no, Integer offset16, double page_fraction, double viewport_ratio) {}
    public record ReadingLocation(ReadingPoint position, boolean exact, long version) {}
    public record ParseInput(String sha256, String parser_key, List<List<String>> pages,
                             List<List<Integer>> paragraph_starts, List<List<Integer>> line_starts, Map<String, Object> render_data) {
        public ParseInput {
            if (line_starts == null) line_starts = List.of();
        }
    }
    public record Question(long parse_id, String sha256, String question, List<Part> parts, Long selection_anchor_id,
                           List<Long> history, Long history_through, Long thread_id) {}
    record Snapshot(long id, DocumentVersions.Version version, String parser, List<List<String>> pages, Map<String, Object> rendering) {}
    record Paragraph(long id, int order, String body, List<Part> parts) {}
    record Selection(List<Part> parts, String quote) {}
    private static final Map<String, String> PARSERS = Map.of("pdf", "pdfjs-5.6.205/server-v1",
            "md", "marked-17.0.5/server-v1", "docx", "mammoth-1.13.1/server-v1");
    private static final TypeReference<List<List<String>>> PAGES = new TypeReference<>() {};
    private static final TypeReference<List<Part>> PARTS = new TypeReference<>() {};
    private final JdbcTemplate jdbc;
    private final LibraryService libraries;
    private final DocumentVersions versions;
    private final FileStorage storage;
    private final ObjectMapper json;
    private final AgentClient agent;
    private final TransactionTemplate transactions;
    private final DocumentIndexService structures;
    private final DocumentTextService text;
    private final ReaderContextService contexts;
    private final SessionAccess access;
    private final AccountQuota quota;
    private final ReaderConversationService conversations;

    public ReaderService(JdbcTemplate jdbc, LibraryService libraries, DocumentVersions versions, FileStorage storage,
                         ObjectMapper json, AgentClient agent, org.springframework.transaction.PlatformTransactionManager manager,
                         DocumentIndexService structures, DocumentTextService text, ReaderContextService contexts,
                         ReaderConversationService conversations, SessionAccess access, AccountQuota quota) {
        this.quota=quota;
        this.access = access;
        this.jdbc = jdbc;
        this.libraries = libraries;
        this.versions = versions;
        this.storage = storage;
        this.json = json;
        this.agent = agent;
        this.transactions = new TransactionTemplate(manager);
        this.structures=structures; this.text=text; this.contexts=contexts;
        this.conversations = conversations;
    }

    private long insert(String sql, Object... args) {
        var key = new GeneratedKeyHolder();
        jdbc.update(connection -> {
            var statement = connection.prepareStatement(sql, java.sql.Statement.RETURN_GENERATED_KEYS);
            for (int i = 0; i < args.length; i++) statement.setObject(i + 1, args[i]);
            return statement;
        }, key);
        return key.getKey().longValue();
    }

    private void lockDocument(String userId, String document) {
        String library = libraries.lockLibrary(userId);
        var found = jdbc.queryForList("SELECT id FROM documents WHERE id=? AND library_id=? FOR UPDATE", String.class, document, library);
        if (found.isEmpty()) throw LibraryService.missing();
    }

    public DocumentVersions.Version file(String userId, String document, Long version, String sha) {
        var doc = libraries.document(userId, document);
        var file = versions.get(document, version, sha);
        String name = file.id() == ((Number) doc.get("currentVersionId")).longValue() ? (String) doc.get("name") : file.name();
        return new DocumentVersions.Version(file.id(), file.documentId(), name, file.format(), file.objectKey(), file.sha256(), file.byteSize());
    }

    private Snapshot snapshot(String userId, String document, long id, String sha) {
        libraries.document(userId, document);
        return jdbc.query("""
                SELECT p.id,p.parser_key,p.pages,p.version_id,p.render_data FROM reader_parses p
                JOIN document_versions v ON v.id=p.version_id WHERE p.id=? AND v.document_id=?
                """, (rs, n) -> {
            var version = versions.get(document, rs.getLong("version_id"), null);
            if (sha != null && !sha.equals(version.sha256())) throw LibraryService.missing();
            if (rs.getString("render_data") == null) throw new ResponseStatusException(HttpStatus.CONFLICT, "该历史解析正在迁移，请稍后重试。");
            return new Snapshot(rs.getLong("id"), version, rs.getString("parser_key"), json.readValue(rs.getString("pages"), PAGES),
                    json.readValue(rs.getString("render_data"), new TypeReference<>() {}));
        }, id, document).stream().findFirst().orElseThrow(LibraryService::missing);
    }

    private Snapshot lazySnapshot(String userId,String document,long parse,String sha) {
        var meta=readingMeta(userId,document,parse);
        if(sha!=null && !sha.equals(meta.version().sha256())) throw LibraryService.missing();
        return new Snapshot(meta.id(),meta.version(),meta.parser(),null,Map.of());
    }
    private Snapshot withText(Snapshot snapshot) {
        if(snapshot.pages()!=null) return snapshot;
        String pages=jdbc.queryForObject("SELECT pages FROM reader_parses WHERE id=?",String.class,snapshot.id());
        return new Snapshot(snapshot.id(),snapshot.version(),snapshot.parser(),json.readValue(pages,PAGES),Map.of());
    }
    private String itemText(Snapshot snapshot,int page,int item) {
        if(snapshot.pages()!=null) {
            if(page<1 || page>snapshot.pages().size() || item<0 || item>=snapshot.pages().get(page-1).size()) throw invalid("原文条目无效。");
            return snapshot.pages().get(page-1).get(item);
        }
        String value=jdbc.queryForObject("SELECT JSON_UNQUOTE(JSON_EXTRACT(pages,?)) FROM reader_parses WHERE id=?",String.class,"$["+(page-1)+"]["+item+"]",snapshot.id());
        if(value==null) throw invalid("原文条目无效。");return value;
    }

    private static ResponseStatusException invalid(String message) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, message);
    }

    private Set<Long> coordinates(List<List<Integer>> values, List<List<String>> pages) {
        Set<Long> result = new HashSet<>();
        if (values == null || values.size() > 200000) throw invalid("段落位置无效。");
        for (var value : values) {
            if (value == null || value.size() != 2 || value.get(0) == null || value.get(1) == null) throw invalid("段落位置无效。");
            int page = value.get(0), item = value.get(1);
            if (page < 1 || page > pages.size() || item < 0 || item >= pages.get(page - 1).size()) throw invalid("段落位置超出原文。");
            result.add(((long) page << 32) | item);
        }
        return result;
    }

    private void validateParse(ParseInput input, DocumentVersions.Version version) {
        if (!Objects.equals(input.sha256(), version.sha256()) || !Objects.equals(input.parser_key(), PARSERS.get(version.format()))) {
            throw invalid("文件哈希或解析版本无效。");
        }
        if (input.pages() == null || input.pages().size() > 5000 || (input.pages().isEmpty() && !version.format().equals("md"))) throw invalid("文档页数无效。");
        long characters = 0, items = 0;
        for (var page : input.pages()) {
            if (page == null) throw invalid("文本条目无效。");
            items += page.size();
            for (String text : page) {
                if (text == null) throw invalid("文本条目无效。");
                characters += text.length();
            }
        }
        if (characters > 8_000_000 || items > 200000) throw invalid("文档文本较大，请分成较小的文件后打开。");
        coordinates(input.paragraph_starts(), input.pages());
        coordinates(input.line_starts(), input.pages());
        if (input.render_data() == null || !input.render_data().containsKey(version.format().equals("pdf") ? "text_contents" : "flow")) throw invalid("缺少服务端渲染快照。");
    }

    @Transactional
    public void publish(String userId, long securityVersion, String document, long versionId, String lease, Map<String, Object> parsed) {
        lockDocument(userId, document);
        if (jdbc.queryForList("SELECT id FROM users WHERE id=? AND security_version=?", String.class, userId, securityVersion).isEmpty())
            throw LibraryService.missing();
        var version = versions.get(document, versionId, null);
        var active = jdbc.queryForList("""
                SELECT version_id FROM parse_jobs WHERE version_id=? AND state='running'
                AND lease_token=? AND lease_until>CURRENT_TIMESTAMP(6) FOR UPDATE
                """, Long.class, versionId, lease);
        if (active.isEmpty()) return;
        ParseInput input = json.convertValue(parsed, ParseInput.class);
        var result = registerVersion(document, version, input);
        String rendering = json.writeValueAsString(input.render_data());
        // Preserve old parse IDs and quote offsets when their text is identical.
        var previous = jdbc.queryForList("SELECT id,pages FROM reader_parses WHERE version_id=? AND render_data IS NULL", versionId);
        for (var old : previous) {
            if (json.readValue((String) old.get("pages"), PAGES).equals(input.pages())) {
                jdbc.update("UPDATE reader_parses SET render_data=? WHERE id=?", rendering, old.get("id"));
            }
        }
        jdbc.update("UPDATE document_versions SET ready_parse_id=? WHERE id=?", result.get("parse_id"), versionId);
        jdbc.update("UPDATE parse_jobs SET state='ready',error=NULL,lease_token=NULL,lease_until=NULL,updated_at=CURRENT_TIMESTAMP(6) WHERE version_id=?", versionId);
    }

    public Map<String, Object> documentSnapshot(String userId, String document, Long versionId, Long requestedParse) {
        libraries.document(userId, document);
        var version = versions.get(document, versionId, null);
        var job = jdbc.queryForMap("SELECT state,error FROM parse_jobs WHERE version_id=?", version.id());
        if (!job.get("state").equals("ready")) {
            var pending = new LinkedHashMap<String, Object>();
            pending.put("state", job.get("state"));
            pending.put("error", job.get("error"));
            pending.put("version_id", version.id());
            return pending;
        }
        long parse = requestedParse == null ? jdbc.queryForObject("SELECT ready_parse_id FROM document_versions WHERE id=?", Long.class, version.id()) : requestedParse;
        var snapshot = snapshot(userId, document, parse, version.sha256());
        if (snapshot.version().id() != version.id()) throw LibraryService.missing();
        var result = new LinkedHashMap<String, Object>();
        result.put("state", "ready");
        result.put("parse_id", snapshot.id());
        result.put("parser_key", snapshot.parser());
        result.put("version_id", version.id());
        result.put("content_sha256", version.sha256());
        result.put("edition_id", document);
        var head = versions.get(document, null, null);
        result.put("latest_sha256", head.sha256());
        result.put("latest_version_id", head.id());
        result.put("pages", snapshot.pages());
        result.put("render_data", snapshot.rendering());
        result.put("citations", answers(document));
        result.put("threads", conversations.threads(version.id()));
        result.put("thread_titles", conversations.titles(version.id()));
        result.put("thread_topics", conversations.topics(version.id()));
        var profile = conversations.profile(userId);
        result.put("learning", profile.learning());
        result.put("preferred_name", profile.preferred_name());
        result.put("learning_revision", profile.revision());
        result.put("highlights", highlights(snapshot.id()));
        return result;
    }

    @Transactional
    public Map<String, Object> retryParse(SessionAccess.Ticket ticket, String document, long versionId) {
        String userId = ticket.writer();
        lockDocument(userId, document);
        var version = versions.get(document, versionId, null);
        jdbc.update("""
                UPDATE parse_jobs SET state='queued',attempts=0,error=NULL,lease_token=NULL,lease_until=NULL,
                next_attempt_at=CURRENT_TIMESTAMP(6),updated_at=CURRENT_TIMESTAMP(6)
                WHERE version_id=? AND (state='failed' OR (state='running' AND lease_until<CURRENT_TIMESTAMP(6)))
                """, version.id());
        return documentSnapshot(userId, document, version.id(), null);
    }

    private Map<String, Object> registerVersion(String document, DocumentVersions.Version version, ParseInput input) {
        validateParse(input, version);
        String fingerprint;
        try {
            byte[] encoded = json.writeValueAsString(List.of(input.pages(), input.paragraph_starts(), input.line_starts())).getBytes(StandardCharsets.UTF_8);
            fingerprint = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(encoded));
        } catch (java.security.NoSuchAlgorithmException error) { throw new IllegalStateException(error); }
        var existing = jdbc.queryForList("SELECT id,fingerprint FROM reader_parses WHERE version_id=? AND parser_key=?", version.id(), input.parser_key());
        long parse;
        if (existing.isEmpty()) {
            parse = insert("INSERT INTO reader_parses(version_id,parser_key,fingerprint,pages,render_data,origin) VALUES (?,?,?,?,?,'server')",
                    version.id(), input.parser_key(), fingerprint, json.writeValueAsString(input.pages()), json.writeValueAsString(input.render_data()));
            indexParagraphs(parse, input);
        } else {
            var previous = existing.getFirst();
            if (!fingerprint.equals(previous.get("fingerprint"))) {
                throw new ResponseStatusException(HttpStatus.CONFLICT, "文本与已保存的解析快照不一致，请使用相同版本的阅读器。");
            }
            parse = ((Number) previous.get("id")).longValue();
        }
        structures.ensure(parse);
        var result = new LinkedHashMap<String, Object>();
        result.put("parse_id", parse);
        result.put("version_id", version.id());
        result.put("edition_id", document);
        result.put("latest_sha256", versions.get(document, null, null).sha256());
        result.put("citations", answers(document));
        return result;
    }

    private void indexParagraphs(long parse, ParseInput input) {
        Set<Long> starts = coordinates(input.paragraph_starts(), input.pages());
        Set<Long> lines = coordinates(input.line_starts(), input.pages());
        var groups = new ArrayList<List<Part>>();
        for (int page = 1; page <= input.pages().size(); page++) {
            var entries = input.pages().get(page - 1);
            for (int item = 0; item < entries.size(); item++) {
                String text = entries.get(item);
                if (text.isEmpty()) continue;
                if (groups.isEmpty() || starts.contains(((long) page << 32) | item)) groups.add(new ArrayList<>());
                groups.getLast().add(new Part(page, item, 0, text.length()));
            }
        }
        int order = 0;
        for (var group : groups) {
            StringBuilder body = new StringBuilder();
            for (var part : group) {
                String text = input.pages().get(part.page_no() - 1).get(part.item_no());
                if (body.length() > 0 && lines.contains(((long) part.page_no() << 32) | part.item_no())
                        && Character.toString(body.charAt(body.length() - 1)).matches("[a-zA-Z0-9,.!?;:]")
                        && Character.toString(text.charAt(0)).matches("[a-zA-Z0-9]")) body.append(' ');
                body.append(text);
            }
            if (body.toString().isBlank()) continue;
            insert("INSERT INTO reader_paragraphs(parse_id,reading_order,body,parts) VALUES (?,?,?,?)",
                    parse, ++order, body.toString(), json.writeValueAsString(group));
        }
    }

    @Transactional(rollbackFor=IOException.class)
    public Map<String, Object> saveMarkdown(SessionAccess.Ticket ticket, String document, long baseVersion, MultipartFile file) throws IOException {
        String userId = ticket.writer();
        lockDocument(userId, document);
        quota.checkStorage(userId,file.getSize());
        var head = versions.get(document, null, null);
        if (head.id() != baseVersion) throw new ResponseStatusException(HttpStatus.CONFLICT, "文档已在其他设备修改，请保留草稿并重新打开最新版。");
        if (!head.format().equals("md")) throw invalid("当前文件不支持 Markdown 编辑。");
        var stored = storage.storeMarkdown(file);
        if (!stored.format().equals("md")) throw invalid("请选择 Markdown 文件。");
        long version = versions.create(document, stored);
        jdbc.update("""
                UPDATE documents SET object_key=?,sha256=?,byte_size=?,revision=revision+1,updated_at=CURRENT_TIMESTAMP(6)
                WHERE id=?
                """, stored.key(), stored.sha256(), stored.size(), document);
        return Map.of("version_id", version, "sha256", stored.sha256(), "state", "queued");
    }

    private List<Paragraph> paragraphs(long parse) {
        return jdbc.query("SELECT * FROM reader_paragraphs WHERE parse_id=? ORDER BY reading_order", (rs, n) ->
                new Paragraph(rs.getLong("id"), rs.getInt("reading_order"), rs.getString("body"),
                        json.readValue(rs.getString("parts"), PARTS)), parse);
    }

    private Map<String, Object> highlights(long parse) {
        return jdbc.query("SELECT revision, marks, notes FROM reader_highlights WHERE parse_id=?", (rs, row) -> {
            Map<String, Object> state = new LinkedHashMap<>();
            state.put("revision", rs.getLong("revision"));
            state.put("marks", json.readValue(rs.getString("marks"), new TypeReference<List<Mark>>() {}));
            if (rs.getString("notes") != null) state.put("notes", json.readValue(rs.getString("notes"), new TypeReference<List<Note>>() {}));
            return state;
        },
                parse).stream().findFirst().orElse(Map.of("revision", 0L, "marks", List.of()));
    }

    @Transactional
    public Map<String, Object> saveHighlights(SessionAccess.Ticket ticket, String document, HighlightEdit edit) {
        String userId = ticket.writer();
        lockDocument(userId, document);
        var source = lazySnapshot(userId, document, edit.parse_id(), null);
        if (edit.marks() == null || edit.marks().size() > 200000) throw invalid("高光范围无效。");
        var current = highlights(source.id());
        if (!current.get("revision").equals(edit.revision())) {
            return Map.of("conflict", true, "current", current);
        }
        var snapshot = withText(source);
        Mark previous = null;
        for (var mark : edit.marks()) {
            if (mark == null || mark.color() == null || !MARK_COLORS.contains(mark.color())) throw invalid("高光颜色无效。");
            if (mark.stroke() != null && mark.stroke().length() > 64) throw invalid("高光标识无效。");
            if (previous != null && !mark.follows(previous)) throw invalid("高光范围顺序无效或重叠。");
            checkOffsets(itemText(snapshot, mark.page_no(), mark.item_no()), mark.start16(), mark.end16());
            previous = mark;
        }
        if (edit.notes() != null) {
            var ids = new HashSet<String>();
            for (var note : edit.notes()) {
                if (note == null || note.id() == null || note.id().isBlank() || note.id().length() > 64 ||
                        !ids.add(note.id()) || note.text() == null || note.text().isBlank() || note.text().length() > 2000 ||
                        quote(snapshot, note.parts()).isBlank()) throw invalid("请检查注释内容与原文范围。");
            }
        }
        jdbc.update("""
                INSERT INTO reader_highlights(parse_id, revision, marks, notes) VALUES (?, 1, ?, ?) AS incoming
                ON DUPLICATE KEY UPDATE revision=reader_highlights.revision+1, marks=incoming.marks,
                    notes=COALESCE(incoming.notes, reader_highlights.notes)
                """, source.id(), json.writeValueAsString(edit.marks()),
                edit.notes() == null ? null : json.writeValueAsString(edit.notes()));
        return Map.of("revision", edit.revision() + 1);
    }

    private static void checkOffsets(String text, int start, int end) {
        if (start < 0 || start >= end || end > text.length()
                || (start > 0 && Character.isLowSurrogate(text.charAt(start)))
                || (end < text.length() && Character.isLowSurrogate(text.charAt(end)))) throw invalid("字符范围超出原文。");
    }

    private String quote(Snapshot snapshot, List<Part> parts) {
        if (parts == null || parts.isEmpty() || parts.size() > 200000) throw invalid("请选择有效的原文。");
        StringBuilder quote = new StringBuilder();
        long previous = -1;
        int previousPage = 0;
        int pageCount=snapshot.pages()==null ? jdbc.queryForObject("SELECT JSON_LENGTH(pages) FROM reader_parses WHERE id=?",Integer.class,snapshot.id()) : snapshot.pages().size();
        for (var part : parts) {
            if (part == null) throw invalid("原文范围无效。");
            long position = ((long) part.page_no() << 32) | part.item_no();
            if (position <= previous || part.page_no() < 1 || part.page_no() > pageCount || part.item_no()<0) throw invalid("原文范围顺序无效。");
            String text=itemText(snapshot,part.page_no(),part.item_no());
            checkOffsets(text, part.start16(), part.end16());
            if (!snapshot.version().format().equals("pdf") && previousPage != 0 && previousPage != part.page_no()) quote.append('\n');
            quote.append(text, part.start16(), part.end16());
            previous = position;
            previousPage = part.page_no();
        }
        return quote.toString();
    }

    private Selection selection(Snapshot snapshot, Question input) {
        List<Part> parts = input.parts();
        if (input.selection_anchor_id() != null) {
            if (parts != null) throw invalid("选区格式无效。");
            var rows = jdbc.queryForList("""
                    SELECT a.selection_parts FROM reader_answers a JOIN reader_parses p ON p.id=a.parse_id
                    JOIN reader_parses t ON t.id=? AND p.pages=t.pages
                    WHERE a.id=? AND p.version_id=? AND a.selection_parts IS NOT NULL
                    """, snapshot.id(), input.selection_anchor_id(), snapshot.version().id());
            if (rows.isEmpty()) throw LibraryService.missing();
            var previous = rows.getFirst();
            parts = json.readValue((String) previous.get("selection_parts"), PARTS);
        }
        return parts == null ? null : new Selection(parts, quote(snapshot, parts));
    }

    @Transactional
    public Map<String, Object> saveSelection(SessionAccess.Ticket ticket, String document, Question input) {
        String userId = ticket.writer();
        lockDocument(userId, document);
        var snapshot = snapshot(userId, document, input.parse_id(), input.sha256());
        var selection = selection(snapshot, input);
        if (selection == null || selection.quote().isBlank()) throw invalid("请选择原文。");
        long answer = insert("""
                INSERT INTO reader_answers(parse_id,selection_parts,quoted_text,web_sources) VALUES (?,?,?,'[]')
                """, snapshot.id(), json.writeValueAsString(selection.parts()), selection.quote());
        saveCitation(answer, 1, snapshot, selection.parts());
        return answer(answer);
    }

    Selection todoSelection(String userId, String document, Question input) {
        var snapshot = snapshot(userId, document, input.parse_id(), input.sha256());
        if (input.selection_anchor_id() != null) throw invalid("请使用当前选区创建待办。");
        var selected = selection(snapshot, input);
        if (selected == null || selected.quote().isBlank()) throw invalid("请选择原文。");
        return selected;
    }

    @Transactional
    public ReaderConversationService.ThreadInfo createThread(SessionAccess.Ticket ticket, String document, ReaderConversationService.Create input) {
        String userId = ticket.writer();
        lockDocument(userId, document);
        var meta = readingMeta(userId, document, input.parse_id());
        return conversations.create(meta.version().id(), input);
    }

    private ReaderConversationService.Scope lockThread(String userId, String document, long parse, long thread) {
        lockDocument(userId, document);
        return conversations.scope(readingMeta(userId, document, parse).version().id(), thread);
    }

    public String threadTopic(SessionAccess.Ticket ticket, String document, long parse, long thread, AssistantTrace.Request trace,String requestKey) {
        String userId = ticket.userId;
        var scope = conversations.scope(readingMeta(userId, document, parse).version().id(), thread);
        var existing = conversations.existingTitle(scope);
        if (!existing.isEmpty()) return existing;
        var basis = conversations.titleTurns(scope);
        if (basis.isEmpty()) return "";
        trace.event("history", Map.of("version_id", scope.version(), "thread_id", scope.thread(),
                "ids", basis.stream().map(ReaderConversationService.SavedTurn::id).toList()));
        String reservation=quota.reserve(ticket,requestKey);
        try {
            var topic = access.during(ticket, () -> agent.title(basis.stream().map(ReaderConversationService.SavedTurn::text).toList(), trace.id));
            if (topic.isBlank()) return "";
            return transactions.execute(status -> {
                var locked = lockThread(userId, document, parse, thread);
                access.lockForCommit(ticket);
                quota.finish(userId,reservation);
                return conversations.saveTopic(locked, basis, topic);
            });
        } finally { quota.release(userId,reservation); }
    }

    @Transactional
    public String renameThread(SessionAccess.Ticket ticket, String document, long thread, ReaderConversationService.Rename input) {
        String userId = ticket.writer();
        return conversations.rename(lockThread(userId, document, input.parse_id(), thread), input.title());
    }

    @Transactional
    public void deleteThread(SessionAccess.Ticket ticket, String document, long parse, long thread, long lastAnswer) {
        String userId = ticket.writer();
        conversations.remove(lockThread(userId, document, parse, thread), lastAnswer);
    }

    @Transactional
    public Object setLearning(SessionAccess.Ticket ticket, String document, ReaderConversationService.LearningInput prefs) {
        String userId = ticket.writer();
        libraries.document(userId, document);
        return conversations.updatePreferences(userId, prefs);
    }

    public Map<String, Object> ask(SessionAccess.Ticket ticket, String document, Question input, boolean explain,
                                   java.util.function.BiConsumer<String, Object> events, AssistantTrace.Request trace,String requestKey) {
        String userId = ticket.userId;
        var meta=readingMeta(userId,document,input.parse_id());
        if(input.sha256()!=null && !input.sha256().equals(meta.version().sha256())) throw LibraryService.missing();
        var snapshot = new Snapshot(meta.id(),meta.version(),meta.parser(),null,Map.of());
        var scope = conversations.scope(snapshot.version().id(), Objects.requireNonNullElse(input.thread_id(), 0L));
        var history = conversations.window(scope,
                explain && input.history() == null && input.history_through() == null ? List.of() : input.history(),
                input.history_through(), explain ? null : input.question());
        trace.event("history", Map.of("version_id", scope.version(), "thread_id", scope.thread(),
                "explicit", input.history()!=null, "through", Objects.requireNonNullElse(input.history_through(), 0L),
                "ids", history.history().stream().map(ReaderConversationService.Turn::id).toList(),
                "older_ids", history.older().stream().map(ReaderConversationService.Turn::id).toList(),
                "summary_chars", history.summary().length(), "summary_through", history.base()));
        var selection = selection(snapshot, input);
        String question = explain ? null : input.question();
        if (!explain && (question == null || question.isBlank() || question.length() > 1000)) throw invalid("请输入 1 到 1000 个字符的问题。");
        if (explain && selection == null) throw invalid("请选择要解释的原文。");
        if (selection != null && (selection.quote().isBlank() || selection.quote().length() > 4000)) throw invalid("请选择一句或一小段原文。");
        if (events != null) events.accept("progress", Map.of("stage", "prepare", "label", "准备文档与选区"));
        String reservation=quota.reserve(ticket,requestKey);
        try {
            var context=contexts.open(ticket,document,snapshot.id());
            try {
                var payload = new LinkedHashMap<String,Object>();
                payload.put("context_id",context.id()); payload.put("question",question);
                history.writeTo(payload);
                var profile = conversations.profile(userId);
                payload.put("learning", profile.learning());
                if (profile.preferred_name()!=null) payload.put("preferred_name", profile.preferred_name());
                var headings = text.sections(snapshot.id(), 0, 7).stream()
                        .filter(row -> ((Number) row.get("level")).intValue() > 0)
                        .map(row -> excerpt((String) row.get("title"), 60))
                        .filter(title -> !title.isBlank()).limit(6).toList();
                payload.put("document", Map.of("characters", context.metadata().characters(),
                        "paragraphs", context.metadata().paragraphs(), "title", excerpt(snapshot.version().name(), 100),
                        "sections", headings));
                if(selection!=null) {
                    var touched=text.touched(snapshot.id(),selection.parts());
                    payload.put("selection",Map.of("quote",selection.quote(),"first",touched.getFirst().get("reading_order"),"last",touched.getLast().get("reading_order")));
                }
                trace.event("agent", Map.of("selection", selection!=null, "turns", history.history().size()));
                Map<String,Object> generated = access.during(ticket, () -> events == null
                        ? agent.answer(payload, trace.id) : agent.streamAnswer(payload, events, trace.id));
                trace.event("verify", Map.of());
                if (events != null) events.accept("progress", Map.of("stage", "verify", "label", "校验引用并保存回答"));
                var saved = transactions.execute(status -> {
                    lockDocument(userId,document);
                    access.lockForCommit(ticket);
                    text.authorize(userId,document,snapshot.id());
                    conversations.validateParent(scope, input.history_through(), input.history());
                    var answer = storeGenerated(snapshot,selection,question,context.grant(),generated,scope.thread());
                    conversations.clearInheritedTopic(scope);
                    conversations.save(scope, history, generated.get("compacted_memory"));
                    var updated = conversations.applyProfile(userId, profile, question, generated.get("profile_update"));
                    if (updated!=null) answer.put("reader_profile", updated);
                    quota.finish(userId,reservation);
                    return answer;
                });
                trace.event("saved", Map.of("answer_id", saved.get("answer_id")));
                return saved;
            } finally { contexts.close(context.id()); }
        } finally { quota.release(userId,reservation); }
    }

    static String excerpt(String value, int limit) {
        if (value == null) return "";
        int end = Math.min(limit, value.length());
        if (end < value.length() && end > 0 && Character.isLowSurrogate(value.charAt(end))) end--;
        return value.substring(0, end);
    }

    private static String compact(String text) { return text.replaceAll("(?U)\\s+", ""); }

    private record ReadingMeta(long id, DocumentVersions.Version version, String parser, int count) {}

    // Routine progress writes read metadata and one text item, never the render tree.
    private ReadingMeta readingMeta(String userId, String document, long parse) {
        libraries.document(userId, document);
        return jdbc.query("""
                SELECT p.id,p.version_id,p.parser_key,JSON_LENGTH(p.pages) AS page_count,
                p.render_data IS NOT NULL AS ready FROM reader_parses p JOIN document_versions v ON v.id=p.version_id
                WHERE p.id=? AND v.document_id=?
                """, (rs, n) -> {
            if (!rs.getBoolean("ready")) throw new ResponseStatusException(HttpStatus.CONFLICT, "该历史解析正在迁移，请稍后重试。");
            return new ReadingMeta(rs.getLong("id"), versions.get(document, rs.getLong("version_id"), null),
                    rs.getString("parser_key"), rs.getInt("page_count"));
        }, parse, document).stream().findFirst().orElseThrow(LibraryService::missing);
    }

    private Snapshot readingText(ReadingMeta meta) {
        String pages = jdbc.queryForObject("SELECT pages FROM reader_parses WHERE id=?", String.class, meta.id());
        return new Snapshot(meta.id(), meta.version(), meta.parser(), json.readValue(pages, PAGES), Map.of());
    }

    public ReadingLocation readingLocation(String userId, String document, ReadingPoint point, Long targetParse) {
        var target = targetParse == null ? null : readingMeta(userId, document, targetParse);
        if (point == null) return new ReadingLocation(null, true, target == null ? 0 : target.version().id());
        var original = readingMeta(userId, document, point.parse_id());
        if (!Double.isFinite(point.page_fraction()) || point.page_fraction() < 0 || point.page_fraction() > 1
                || !Double.isFinite(point.viewport_ratio()) || point.viewport_ratio() < 0 || point.viewport_ratio() > 1
                || point.page_no() < 1 || point.page_no() > original.count()) throw invalid("阅读位置超出文档范围。");
        if ((point.item_no() == null) != (point.offset16() == null)) throw invalid("阅读位置格式无效。");
        List<Part> range = null;
        if (point.item_no() != null) {
            String pagePath = "$[" + (point.page_no() - 1) + "]";
            int items = jdbc.queryForObject("SELECT JSON_LENGTH(JSON_EXTRACT(pages,?)) FROM reader_parses WHERE id=?", Integer.class, pagePath, original.id());
            if (point.item_no() < 0 || point.item_no() >= items) throw invalid("阅读条目无效。");
            String text = jdbc.queryForObject("SELECT JSON_UNQUOTE(JSON_EXTRACT(pages,?)) FROM reader_parses WHERE id=?", String.class,
                    pagePath + "[" + point.item_no() + "]", original.id());
            int offset = point.offset16();
            if (offset < 0 || offset >= text.length() || Character.isLowSurrogate(text.charAt(offset))) throw invalid("阅读字符位置无效。");
            range = List.of(new Part(point.page_no(), point.item_no(), offset, offset + Character.charCount(text.codePointAt(offset))));
        } else if (!original.version().format().equals("pdf")) throw invalid("正文阅读位置缺少文字条目。");
        if (target == null || target.id() == original.id()) return new ReadingLocation(point, true, original.version().id());
        if (target.count() == 0) return new ReadingLocation(null, false, target.version().id());
        if (original.version().id() == target.version().id() && Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT p.pages=t.pages FROM reader_parses p JOIN reader_parses t ON t.id=? WHERE p.id=?", Boolean.class, target.id(), original.id())))
            return new ReadingLocation(new ReadingPoint(target.id(), point.page_no(), point.item_no(), point.offset16(), point.page_fraction(), point.viewport_ratio()), true, target.version().id());
        Snapshot targetText = null;
        List<Part> mapped = null;
        if (range != null && original.version().format().equals("md") && target.version().format().equals("md")) {
            targetText = readingText(target);
            mapped = remap(readingText(original), targetText, range);
        }
        if (mapped != null) {
            var part = mapped.getFirst();
            return new ReadingLocation(new ReadingPoint(target.id(), part.page_no(), part.item_no(), part.start16(), point.page_fraction(), point.viewport_ratio()), true, target.version().id());
        }
        int page = Math.min(point.page_no(), target.count());
        if (target.version().format().equals("pdf"))
            return new ReadingLocation(new ReadingPoint(target.id(), page, null, null, point.page_fraction(), point.viewport_ratio()), false, target.version().id());
        var pages = (targetText == null ? readingText(target) : targetText).pages();
        for (int distance = 0; distance < pages.size(); distance++) {
            for (int candidate : new int[]{page - 1 + distance, page - 1 - distance}) {
                if (candidate < 0 || candidate >= pages.size()) continue;
                var items = pages.get(candidate);
                for (int item = 0; item < items.size(); item++) if (!items.get(item).isBlank())
                    return new ReadingLocation(new ReadingPoint(target.id(), candidate + 1, item, 0, 0, point.viewport_ratio()), false, target.version().id());
            }
        }
        return new ReadingLocation(null, false, target.version().id());
    }

    private Map<String, Object> storeGenerated(Snapshot snapshot, Selection selection, String question,
                                               ReaderContextService.Grant grant, Map<String, Object> generated, long thread) {
        String body = (String) generated.get("body");
        if (body == null || body.isBlank() || body.length() > 20000) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "回答格式无效。");
        List<Map<String, Object>> sources = json.convertValue(generated.get("sources"), new TypeReference<>() {});
        if (sources == null || sources.size() > 80) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "回答依据无效。");
        var numbers = new TreeSet<Integer>();
        var matcher = Pattern.compile("\\[S(\\d+)]").matcher(body);
        while (matcher.find()) {
            int number;
            try { number = Integer.parseInt(matcher.group(1)); }
            catch (NumberFormatException error) { throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "回答引用编号无效。"); }
            if (number < 1 || number > sources.size()) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "回答引用编号无效。");
            numbers.add(number);
        }
        var mode = generated.get("context_mode");
        var webSources = verifyWebSources(body, generated.getOrDefault("web_sources", List.of()));
        boolean validWithoutDocument = question != null && ("knowledge".equals(mode) || "memory".equals(mode) || ("web".equals(mode) &&
                (!webSources.isEmpty() || body.equals("联网搜索暂时不可用，未能核实网页信息。") ||
                        body.equals("本次联网搜索没有取得足以回答问题的网页依据。"))));
        if (numbers.isEmpty() && !validWithoutDocument && !body.equals("当前提供的文档内容中没有找到足以回答这个问题的依据。"))
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "回答缺少原文依据。");
        var evidence = new LinkedHashMap<Integer, List<Part>>();
        for (int number : numbers) {
            var source = sources.get(number - 1);
            long anchor = ((Number) source.get("anchor")).longValue();
            String text = (String) source.get("text");
            if (text == null || text.isBlank()) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "回答依据为空。");
            if (anchor == 0 && selection != null && compact(selection.quote()).contains(compact(text))) {
                evidence.put(number, selection.parts());
            } else {
                if(text.length()>7000 || !grant.provides(anchor,text)) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,"回答依据不属于本次读取的原文。");
                evidence.put(number,this.text.excerptParts(snapshot.id(),anchor,text));
            }
        }
        long id = insert("""
                INSERT INTO reader_answers(parse_id,selection_parts,quoted_text,question,body,context_mode,web_sources,tool_trace,thread_id)
                VALUES (?,?,?,?,?,?,?,?,?)
                """, snapshot.id(), selection == null ? null : json.writeValueAsString(selection.parts()),
                selection == null ? null : selection.quote(), question, body, mode,
                json.writeValueAsString(webSources), json.writeValueAsString(grant.trace()), thread);
        evidence.forEach((number, parts) -> saveCitation(id, number, snapshot, parts));
        return answer(id);
    }

    private List<Map<String, Object>> verifyWebSources(String body, Object value) {
        try {
            List<Map<String, Object>> sources = json.convertValue(value, new TypeReference<>() {});
            if (sources == null || sources.size() > 5) throw new IllegalArgumentException();
            var markers = new HashSet<String>();
            var matcher = Pattern.compile("\\[W(\\d+)]").matcher(body);
            while (matcher.find()) markers.add(matcher.group(1));
            for (int i = 0; i < sources.size(); i++) {
                var source = sources.get(i);
                if (!Integer.valueOf(i + 1).equals(source.get("source_no")) || !markers.remove(String.valueOf(i + 1))
                        || !(source.get("title") instanceof String title) || title.isBlank() || title.length() > 400
                        || !(source.get("url") instanceof String url) || url.length() > 2048) throw new IllegalArgumentException();
                var uri = java.net.URI.create(url);
                if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getUserInfo() != null)
                    throw new IllegalArgumentException();
            }
            if (!markers.isEmpty()) throw new IllegalArgumentException();
            return sources;
        } catch (IllegalArgumentException error) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "回答的网页来源无效。");
        }
    }

    private void saveCitation(long answer, int source, Snapshot snapshot, List<Part> parts) {
        jdbc.update("INSERT INTO reader_citations(answer_id,source_no,quoted_text,parts) VALUES (?,?,?,?)",
                answer, source, quote(snapshot, parts), json.writeValueAsString(parts));
    }

    private Map<String, Object> answer(long id) {
        var row = jdbc.queryForMap("SELECT a.*,p.version_id FROM reader_answers a JOIN reader_parses p ON p.id=a.parse_id WHERE a.id=?", id);
        var result = new LinkedHashMap<String, Object>();
        result.put("answer_id", id);
        result.put("thread_id", row.get("thread_id"));
        result.put("parse_id", row.get("parse_id"));
        result.put("version_id", row.get("version_id"));
        result.put("source_no", 1);
        result.put("quoted_text", row.get("quoted_text"));
        result.put("question", row.get("question"));
        result.put("explanation", row.get("body"));
        result.put("context_mode", row.get("context_mode"));
        result.put("selection_anchor_id", row.get("selection_parts") == null ? null : id);
        if (row.get("question") == null && row.get("body") == null && row.get("selection_parts") != null) {
            result.put("parts", json.readValue((String) row.get("selection_parts"), PARTS));
        }
        result.put("web_sources", json.readValue((String) row.get("web_sources"), new TypeReference<List<Map<String, Object>>>() {}));
        result.put("tool_trace",row.get("tool_trace")==null ? List.of() : json.readValue((String)row.get("tool_trace"),new TypeReference<List<Map<String,Object>>>() {}));
        return result;
    }

    private List<Map<String, Object>> answers(String document) {
        return jdbc.queryForList("""
                SELECT a.id FROM reader_answers a JOIN reader_parses p ON p.id=a.parse_id
                JOIN document_versions v ON v.id=p.version_id WHERE v.document_id=? ORDER BY a.id DESC
                """, Long.class, document).stream().map(this::answer).toList();
    }

    @Transactional
    public void deleteRecord(SessionAccess.Ticket ticket, String document, long answerId) {
        String userId = ticket.writer();
        lockDocument(userId, document);
        var rows = jdbc.queryForList("""
                SELECT a.id,p.version_id,a.thread_id FROM reader_answers a JOIN reader_parses p ON p.id=a.parse_id
                JOIN document_versions v ON v.id=p.version_id WHERE a.id=? AND v.document_id=?
                """, answerId, document);
        if (rows.isEmpty()) throw LibraryService.missing();
        // Derived data must be rebuilt from the remaining conversation turns.
        jdbc.update("""
                DELETE FROM reader_thread_topics WHERE version_id=? AND (thread_id=? OR
                thread_id IN (SELECT thread_id FROM reader_thread_history WHERE answer_id=?))
                """, rows.getFirst().get("version_id"), rows.getFirst().get("thread_id"), answerId);
        jdbc.update("""
                DELETE FROM reader_conversation_memory WHERE version_id=? AND (thread_id=? OR
                thread_id IN (SELECT thread_id FROM reader_thread_history WHERE answer_id=?))
                """, rows.getFirst().get("version_id"), rows.getFirst().get("thread_id"), answerId);
        jdbc.update("DELETE FROM reader_answers WHERE id=?", answerId);
    }

    public Map<String, Object> citation(String userId, String document, long answerId, int source, Long targetParse) {
        libraries.document(userId, document);
        var rows = jdbc.queryForList("""
                SELECT a.parse_id,c.parts,c.quoted_text FROM reader_citations c
                JOIN reader_answers a ON a.id=c.answer_id JOIN reader_parses p ON p.id=a.parse_id
                JOIN document_versions v ON v.id=p.version_id
                WHERE c.answer_id=? AND c.source_no=? AND v.document_id=?
                """, answerId, source, document);
        if (rows.isEmpty()) throw LibraryService.missing();
        var row = rows.getFirst();
        List<Part> parts = json.readValue((String) row.get("parts"), PARTS);
        String expected = (String) row.get("quoted_text");
        return sourceLocation(userId, document, ((Number) row.get("parse_id")).longValue(), parts, expected, targetParse, answerId + "/" + source);
    }

    public Object sections(String userId,String document,long parse,int offset,int limit) {
        text.metadata(userId,document,parse);
        return Map.of("sections",text.sections(parse,offset,limit));
    }

    public Map<String,Object> searchHit(String userId,String document,long parse,long paragraph,String query,Long targetParse) {
        text.metadata(userId,document,parse);
        var match=text.searchMatch(parse,paragraph,query);
        int start=((Number)match.get("start16")).intValue();
        String matched=(String)match.get("matched");
        var parts=text.intervalParts(parse,paragraph,start,start+matched.length());
        String expected=quote(lazySnapshot(userId,document,parse,null),parts);
        var result=sourceLocation(userId,document,parse,parts,expected,targetParse,"search/"+paragraph);
        result.put("query",query);return result;
    }

    Map<String, Object> sourceLocation(String userId, String document, long parse, List<Part> parts, String expected,
                                       Long targetParse, String anchor) {
        var original = lazySnapshot(userId, document, parse, null);
        if (!quote(original, parts).equals(expected)) throw invalid("引用原文校验失败。");
        Snapshot shown = original;
        boolean historical = false;
        if (targetParse != null && targetParse != original.id()) {
            var target = lazySnapshot(userId, document, targetParse, null);
            boolean identical=original.version().id()==target.version().id() && Boolean.TRUE.equals(jdbc.queryForObject("SELECT p.pages=t.pages FROM reader_parses p JOIN reader_parses t ON t.id=? WHERE p.id=?",Boolean.class,target.id(),original.id()));
            List<Part> mapped = identical ? parts : original.version().format().equals("md") ? remap(withText(original), withText(target), parts) : null;
            if (mapped == null) historical = true;
            else { parts = mapped; shown = target; }
        }
        var result = new LinkedHashMap<String, Object>();
        result.put("parse_id", shown.id());
        result.put("version_id", shown.version().id());
        result.put("parser_key", shown.parser());
        result.put("content_sha256", shown.version().sha256());
        result.put("anchor_id", anchor);
        result.put("quoted_text", expected);
        result.put("historical", historical);
        var finalSnapshot = shown;
        result.put("parts", parts.stream().map(p -> Map.of("page_no", p.page_no(), "item_no", p.item_no(), "start16", p.start16(),
                "end16", p.end16(), "raw_text", itemText(finalSnapshot,p.page_no(),p.item_no()))).toList());
        return result;
    }

    private List<Part> remap(Snapshot original, Snapshot target, List<Part> parts) {
        if (!original.parser().split("/", 2)[0].equals(target.parser().split("/", 2)[0])) return null;
        List<String> oldBlocks = original.pages().stream().map(p -> String.join("", p)).toList();
        List<String> newBlocks = target.pages().stream().map(p -> String.join("", p)).toList();
        var mapping = new HashMap<Integer, Integer>();
        for (var part : parts) {
            String block = oldBlocks.get(part.page_no() - 1);
            if (Collections.frequency(oldBlocks, block) != 1 || Collections.frequency(newBlocks, block) != 1) return null;
            int page = newBlocks.indexOf(block) + 1;
            // Equal blocks with differently split text nodes cannot preserve item offsets.
            if (!original.pages().get(part.page_no() - 1).equals(target.pages().get(page - 1))) return null;
            mapping.put(part.page_no(), page);
        }
        if (mapping.entrySet().stream().map(e -> e.getValue() - e.getKey()).distinct().count() != 1) return null;
        return parts.stream().map(p -> new Part(mapping.get(p.page_no()), p.item_no(), p.start16(), p.end16())).toList();
    }
}
