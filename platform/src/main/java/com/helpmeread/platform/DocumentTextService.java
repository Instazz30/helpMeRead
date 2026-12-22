package com.helpmeread.platform;

import java.util.*;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;

/** Bounded reads over an immutable, owner-authorized document snapshot. */
@Service
public class DocumentTextService {
    public record Meta(long parse, long version, String parser, String sha, String format, int paragraphs, long characters) {}
    private final JdbcTemplate jdbc;
    private final LibraryService libraries;
    private final DocumentIndexService index;
    private final ObjectMapper json;

    public DocumentTextService(JdbcTemplate jdbc, LibraryService libraries, DocumentIndexService index, ObjectMapper json) {
        this.jdbc=jdbc; this.libraries=libraries; this.index=index; this.json=json;
    }
    public Meta authorize(String userId, String document, long parse) {
        libraries.document(userId,document);
        var rows=jdbc.query("""
                SELECT p.id,p.version_id,p.parser_key,v.sha256,v.format FROM reader_parses p
                JOIN document_versions v ON v.id=p.version_id WHERE p.id=? AND v.document_id=? AND p.render_data IS NOT NULL
                """,(rs,n)->new Meta(rs.getLong(1),rs.getLong(2),rs.getString(3),rs.getString(4),rs.getString(5),0,0),parse,document);
        if(rows.isEmpty()) throw LibraryService.missing();
        return rows.getFirst();
    }
    public Meta metadata(String userId,String document,long parse) {
        var meta=authorize(userId,document,parse); index.ensure(parse);
        var counts=jdbc.queryForMap("SELECT paragraph_count AS count,character_count AS chars FROM reader_parses WHERE id=?",parse);
        return new Meta(parse,meta.version(),meta.parser(),meta.sha(),meta.format(),((Number)counts.get("count")).intValue(),((Number)counts.get("chars")).longValue());
    }
    public List<Map<String,Object>> sections(long parse,int offset,int limit) {
        return jdbc.queryForList("SELECT id,parent_id,title,level,kind,start_order,end_order FROM reader_sections WHERE parse_id=? ORDER BY start_order,level,id LIMIT ? OFFSET ?",parse,limit,offset);
    }
    private Map<String,Object> section(long parse,long section) {
        var rows=jdbc.queryForList("SELECT start_order,end_order FROM reader_sections WHERE parse_id=? AND id=?",parse,section);
        if(rows.isEmpty()) throw bad("章节不属于本次文档。"); return rows.getFirst();
    }
    public List<Map<String,Object>> search(long parse,String query,Long section,int offset,int limit,boolean definitions) {
        boolean indexed=LibraryService.indexedQuery(query);
        var rows=search(parse,query,section,offset,limit,definitions,indexed);
        return indexed && rows.isEmpty() ? search(parse,query,section,offset,limit,definitions,false) : rows;
    }
    private List<Map<String,Object>> search(long parse,String query,Long section,int offset,int limit,boolean definitions,boolean indexed) {
        var args=new ArrayList<Object>();
        String predicate="p.parse_id=? AND "+(indexed ? "MATCH(p.body) AGAINST (? IN NATURAL LANGUAGE MODE)>0" : "LOCATE(LOWER(?),LOWER(p.body))>0");
        args.add(parse); args.add(query);
        if(section!=null) {
            var bounds=section(parse,section); predicate+=" AND p.reading_order BETWEEN ? AND ?";
            args.add(bounds.get("start_order")); args.add(bounds.get("end_order"));
        }
        String priority=definitions ? "CASE WHEN p.body REGEXP '(作用|职责|指的是|is a)' AND CHAR_LENGTH(p.body)<1400 THEN 4 WHEN p.body REGEXP '(用于|用来|负责|is used)' AND CHAR_LENGTH(p.body)<1400 THEN 3 WHEN p.body REGEXP '(def |class |function |const |let |var )' THEN 2 WHEN s.title REGEXP '(为什么|是什么|作用|说明|what|purpose)' THEN 1 ELSE 0 END DESC," : "";
        String sql="SELECT p.id AS anchor_id,p.reading_order,s.id AS section_id,s.title AS section_title,s.start_order AS section_start,"
                +"SUBSTRING(p.body,GREATEST(1,LOCATE(LOWER(?),LOWER(p.body))-140),700) AS normalized_text "
                +"FROM reader_paragraphs p LEFT JOIN reader_sections s ON s.id=p.section_id WHERE "+predicate
                +" ORDER BY "+priority+"(LOCATE(LOWER(?),LOWER(p.body))>0) DESC,MATCH(p.body) AGAINST (? IN NATURAL LANGUAGE MODE) DESC,p.reading_order LIMIT ? OFFSET ?";
        args.add(0,query); args.add(query); args.add(query); args.add(limit); args.add(offset);
        return jdbc.queryForList(sql,args.toArray());
    }
    public List<Map<String,Object>> read(long parse,List<Long> anchors,int first,int count,Long section,String focus,int textOffset,int chars) {
        var args=new ArrayList<Object>();
        String start=textOffset>0 ? "?" : "GREATEST(1,LOCATE(LOWER(?),LOWER(p.body))-240)";
        args.add(textOffset>0?textOffset+1:focus); args.add(chars);
        String sql="SELECT p.id AS anchor_id,p.reading_order,s.id AS section_id,s.title AS section_title,s.start_order AS section_start,"
                +"SUBSTRING(p.body,"+start+",?) AS normalized_text,CHAR_LENGTH(p.body) AS characters FROM reader_paragraphs p LEFT JOIN reader_sections s ON s.id=p.section_id WHERE p.parse_id=?";
        args.add(parse);
        if(anchors!=null && !anchors.isEmpty()) {
            sql+=" AND p.id IN ("+String.join(",",Collections.nCopies(anchors.size(),"?"))+")"; args.addAll(anchors);
        } else { sql+=" AND p.reading_order>=?"; args.add(first); }
        if(section!=null) { var bounds=section(parse,section); sql+=" AND p.reading_order BETWEEN ? AND ?"; args.add(bounds.get("start_order")); args.add(bounds.get("end_order")); }
        sql+=" ORDER BY p.reading_order LIMIT ?"; args.add(count);
        var rows=jdbc.queryForList(sql,args.toArray());
        if(anchors!=null && !anchors.isEmpty() && rows.size()!=new HashSet<>(anchors).size()) throw bad("段落不属于本次读取范围。");
        return rows;
    }
    public List<Map<String,Object>> shortDocument(long parse) {
        long size=jdbc.queryForObject("SELECT character_count FROM reader_parses WHERE id=?",Long.class,parse);
        long count=jdbc.queryForObject("SELECT paragraph_count FROM reader_parses WHERE id=?",Long.class,parse);
        if(size>6000 || count>80) throw bad("长文档必须分段读取。");
        return read(parse,null,1,6001,null,"",0,6001);
    }
    public List<Map<String,Object>> touched(long parse,List<ReaderService.Part> parts) {
        var ids=new LinkedHashSet<Long>();
        for(var part:parts) ids.addAll(jdbc.queryForList("SELECT paragraph_id FROM reader_paragraph_items WHERE parse_id=? AND page_no=? AND item_no=? AND start16<? AND end16>?",Long.class,
                parse,part.page_no(),part.item_no(),part.end16(),part.start16()));
        if(ids.isEmpty()) throw bad("未找到选区所在段落。");
        return jdbc.queryForList("SELECT id,reading_order FROM reader_paragraphs WHERE parse_id=? AND id IN ("+String.join(",",Collections.nCopies(ids.size(),"?"))+") ORDER BY reading_order",
                java.util.stream.Stream.concat(java.util.stream.Stream.of(parse),ids.stream()).toArray());
    }

    /** Locate exact excerpt text in the canonical paragraph, then map UTF-16 intervals to text-layer items. */
    public List<ReaderService.Part> excerptParts(long parse,long anchor,String text) {
        var matches=jdbc.queryForList("""
                SELECT OCTET_LENGTH(CONVERT(SUBSTRING(body,1,LOCATE(? COLLATE utf8mb4_bin,body COLLATE utf8mb4_bin)-1) USING utf16))/2 AS start16
                FROM reader_paragraphs WHERE parse_id=? AND id=? AND LOCATE(? COLLATE utf8mb4_bin,body COLLATE utf8mb4_bin)>0
                """,text,parse,anchor,text);
        if(matches.isEmpty()) throw bad("依据与当前文档原文不一致。");
        int start=((Number)matches.getFirst().get("start16")).intValue();
        return intervalParts(parse,anchor,start,start+text.length());
    }
    public List<ReaderService.Part> intervalParts(long parse,long anchor,int start,int end) {
        var rows=jdbc.queryForList("""
                SELECT page_no,item_no,start16,end16,body_start16 FROM reader_paragraph_items
                WHERE parse_id=? AND paragraph_id=? AND body_start16<? AND body_start16+end16-start16>?
                ORDER BY page_no,item_no
                """,parse,anchor,end,start);
        var parts=new ArrayList<ReaderService.Part>();
        for(var row:rows) {
            int body=((Number)row.get("body_start16")).intValue(), raw=((Number)row.get("start16")).intValue(), length=((Number)row.get("end16")).intValue()-raw;
            int left=Math.max(0,start-body),right=Math.min(length,end-body);
            if(left<right) parts.add(new ReaderService.Part(((Number)row.get("page_no")).intValue(),((Number)row.get("item_no")).intValue(),raw+left,raw+right));
        }
        if(parts.isEmpty()) throw bad("没有可定位的原文文字。"); return parts;
    }
    public Map<String,Object> searchMatch(long parse,long anchor,String query) {
        var rows=jdbc.queryForList("""
                SELECT SUBSTRING(body,GREATEST(1,LOCATE(LOWER(?),LOWER(body))-80),300) AS snippet,
                OCTET_LENGTH(CONVERT(SUBSTRING(body,1,LOCATE(LOWER(?),LOWER(body))-1) USING utf16))/2 AS start16,
                SUBSTRING(body,LOCATE(LOWER(?),LOWER(body)),CHAR_LENGTH(?)) AS matched
                FROM reader_paragraphs WHERE parse_id=? AND id=? AND LOCATE(LOWER(?),LOWER(body))>0
                """,query,query,query,query,parse,anchor,query);
        if(rows.isEmpty()) throw LibraryService.missing(); return rows.getFirst();
    }
    static ResponseStatusException bad(String message) { return new ResponseStatusException(HttpStatus.BAD_REQUEST,message); }
}
