package com.helpmeread.platform;

import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.support.GeneratedKeyHolder;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

/** One-time structural indexing; existing parse IDs, text and citation offsets stay immutable. */
@Service
public class DocumentIndexService {
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final TransactionTemplate transactions;
    private record Heading(int order, int level, String title, String kind) {}
    private record Parent(int level, long id) {}

    public DocumentIndexService(JdbcTemplate jdbc, ObjectMapper json, org.springframework.transaction.PlatformTransactionManager manager) {
        this.jdbc = jdbc; this.json = json; transactions = new TransactionTemplate(manager);
    }

    @Scheduled(fixedDelay=2000, initialDelay=1500)
    public void backfill() {
        var ids = jdbc.queryForList("SELECT id FROM reader_parses WHERE structure_version=0 AND render_data IS NOT NULL ORDER BY id LIMIT 1", Long.class);
        for (long id : ids) try { ensure(id); } catch (org.springframework.dao.DataAccessException ignored) {
            // Deleted or concurrently published documents will be checked again on demand.
        }
    }

    public void ensure(long parse) {
        Integer ready = jdbc.query("SELECT structure_version FROM reader_parses WHERE id=?", (rs,n) -> rs.getInt(1), parse).stream().findFirst().orElse(null);
        if (ready == null || ready >= 1) return;
        transactions.executeWithoutResult(status -> {
            var rows = jdbc.queryForList("SELECT pages,render_data,structure_version FROM reader_parses WHERE id=? FOR UPDATE", parse);
            if (rows.isEmpty() || ((Number) rows.getFirst().get("structure_version")).intValue() >= 1 || rows.getFirst().get("render_data") == null) return;
            var pages = json.readValue((String) rows.getFirst().get("pages"), new TypeReference<List<List<String>>>() {});
            var rendering = json.readValue((String) rows.getFirst().get("render_data"), new TypeReference<Map<String,Object>>() {});
            var paragraphs = jdbc.queryForList("SELECT id,reading_order,body,parts FROM reader_paragraphs WHERE parse_id=? ORDER BY reading_order", parse);
            jdbc.update("DELETE FROM reader_paragraph_items WHERE parse_id=?", parse);
            jdbc.update("DELETE FROM reader_sections WHERE parse_id=?", parse);
            var pageOrders = new TreeMap<Integer,Integer>();
            var batch = new ArrayList<Object[]>();
            long characters=0;
            for (var paragraph : paragraphs) {
                long anchor = ((Number) paragraph.get("id")).longValue();
                int order = ((Number) paragraph.get("reading_order")).intValue(), offset = 0;
                String body = (String) paragraph.get("body");
                characters+=body.codePointCount(0,body.length());
                var parts = json.readValue((String) paragraph.get("parts"), new TypeReference<List<ReaderService.Part>>() {});
                for (var part : parts) {
                    String text = pages.get(part.page_no()-1).get(part.item_no()).substring(part.start16(),part.end16());
                    int found = body.indexOf(text, offset);
                    if (found < 0 || !body.substring(offset,found).isBlank()) throw new IllegalStateException("原文结构与段落不一致。");
                    batch.add(new Object[]{parse,part.page_no(),part.item_no(),anchor,part.start16(),part.end16(),found});
                    pageOrders.putIfAbsent(part.page_no(),order);
                    offset = found + text.length();
                    if (batch.size() == 500) { insertItems(batch); batch.clear(); }
                }
            }
            insertItems(batch);
            if (!paragraphs.isEmpty()) {
                int end = ((Number) paragraphs.getLast().get("reading_order")).intValue();
                long root = section(parse,null,new Heading(1,0,"正文","document"),end);
                var headings = new ArrayList<Heading>();
                if (rendering.get("flow") instanceof Map<?,?> flow) {
                    var nodes = new HashMap<Integer,Map<?,?>>();
                    collect(flow.get("nodes"),nodes);
                    if (flow.get("blocks") instanceof List<?> blocks) for (int page=0;page<blocks.size();page++) {
                        var block = (Map<?,?>) blocks.get(page);
                        var node = nodes.get(((Number) block.get("sheet")).intValue());
                        if (node != null && node.get("tag") instanceof String tag && tag.matches("h[1-6]")) {
                            var order = pageOrders.ceilingEntry(page+1);
                            if (order != null) headings.add(new Heading(order.getValue(),tag.charAt(1)-'0',text(node).strip(),"heading"));
                        }
                    }
                } else {
                    if (rendering.get("outline") instanceof List<?> outline) for (Object item : outline) {
                        var entry = (Map<?,?>) item;
                        var order = pageOrders.ceilingEntry(((Number) entry.get("page_no")).intValue());
                        if (order != null) headings.add(new Heading(order.getValue(),((Number) entry.get("level")).intValue(),String.valueOf(entry.get("title")),"bookmark"));
                    }
                    if (headings.isEmpty()) for (var entry : pageOrders.entrySet()) headings.add(new Heading(entry.getValue(),1,"第 " + entry.getKey() + " 页","page"));
                }
                headings.sort(Comparator.comparingInt(Heading::order));
                var stack = new ArrayDeque<Parent>(); stack.push(new Parent(0,root));
                for (int i=0;i<headings.size();i++) {
                    var heading = headings.get(i);
                    if (heading.title().isBlank()) continue;
                    int last = end;
                    for (int j=i+1;j<headings.size();j++) if (headings.get(j).level() <= heading.level()) { last = Math.max(heading.order(),headings.get(j).order()-1); break; }
                    while (stack.size()>1 && stack.peek().level() >= heading.level()) stack.pop();
                    long id = section(parse,stack.peek().id(),heading,last);
                    stack.push(new Parent(heading.level(),id));
                }
                jdbc.update("""
                        UPDATE reader_paragraphs p SET section_id=(SELECT s.id FROM reader_sections s
                        WHERE s.parse_id=p.parse_id AND p.reading_order BETWEEN s.start_order AND s.end_order
                        ORDER BY s.level DESC,s.start_order DESC,s.id DESC LIMIT 1) WHERE p.parse_id=?
                        """, parse);
            }
            jdbc.update("UPDATE reader_parses SET structure_version=1,paragraph_count=?,character_count=? WHERE id=?",paragraphs.size(),characters,parse);
        });
    }

    private void insertItems(List<Object[]> rows) {
        if (!rows.isEmpty()) jdbc.batchUpdate("INSERT INTO reader_paragraph_items(parse_id,page_no,item_no,paragraph_id,start16,end16,body_start16) VALUES (?,?,?,?,?,?,?)",rows);
    }
    private long section(long parse, Long parent, Heading heading, int end) {
        var key = new GeneratedKeyHolder();
        jdbc.update(connection -> {
            var statement = connection.prepareStatement("INSERT INTO reader_sections(parse_id,parent_id,title,level,kind,start_order,end_order) VALUES (?,?,?,?,?,?,?)",java.sql.Statement.RETURN_GENERATED_KEYS);
            statement.setLong(1,parse); statement.setObject(2,parent); statement.setString(3,ReaderService.excerpt(heading.title(),255));
            statement.setInt(4,heading.level()); statement.setString(5,heading.kind()); statement.setInt(6,heading.order()); statement.setInt(7,end); return statement;
        },key);
        return key.getKey().longValue();
    }
    private void collect(Object value, Map<Integer,Map<?,?>> nodes) {
        if (!(value instanceof List<?> list)) return;
        for (Object item : list) if (item instanceof Map<?,?> node) {
            nodes.put(((Number) node.get("id")).intValue(),node); collect(node.get("children"),nodes);
        }
    }
    private String text(Map<?,?> node) {
        if (node.get("text") instanceof String value) return value;
        StringBuilder value = new StringBuilder();
        if (node.get("children") instanceof List<?> children) for (Object child : children) value.append(text((Map<?,?>) child));
        return value.toString();
    }
}
