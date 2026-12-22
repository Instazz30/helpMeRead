package com.helpmeread.platform;

import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

@Service
public class LibrarySearchService {
    private final JdbcTemplate jdbc;
    private final LibraryService libraries;
    public LibrarySearchService(JdbcTemplate jdbc,LibraryService libraries) { this.jdbc=jdbc;this.libraries=libraries; }

    public List<Map<String,Object>> enrich(String userId,List<Map<String,Object>> documents,String query) {
        if(documents.isEmpty()) return documents;
        if(query==null || query.isBlank()) { documents.forEach(document->document.remove("_bodyIndexed"));return documents; }
        boolean indexed=Boolean.TRUE.equals(documents.getFirst().get("_bodyIndexed"));
        var args=new ArrayList<Object>();Collections.addAll(args,query,query,query,query,query,libraries.libraryId(userId));
        documents.forEach(document->args.add(document.get("id")));
        String sql="""
                SELECT * FROM (
                  SELECT d.id AS document_id,v.id AS version_id,p.id AS parse_id,b.id AS paragraph_id,b.reading_order,
                  s.title AS section_title,s.kind AS section_kind,
                  COALESCE((SELECT i.page_no FROM reader_paragraph_items i WHERE i.paragraph_id=b.id
                    AND i.body_start16+i.end16-i.start16>OCTET_LENGTH(CONVERT(SUBSTRING(b.body,1,LOCATE(LOWER(?),LOWER(b.body))-1) USING utf16))/2
                    ORDER BY i.body_start16 LIMIT 1),JSON_EXTRACT(b.parts,'$[0].page_no')) AS page_no,
                  SUBSTRING(b.body,GREATEST(1,LOCATE(LOWER(?),LOWER(b.body))-64),384) AS snippet,
                  SUBSTRING(b.body,LOCATE(LOWER(?),LOWER(b.body)),CHAR_LENGTH(?)) AS matched,
                  ROW_NUMBER() OVER(PARTITION BY d.id ORDER BY b.reading_order) AS hit_number
                  FROM documents d JOIN document_versions v ON v.id=d.current_version_id
                  JOIN reader_parses p ON p.id=v.ready_parse_id JOIN reader_paragraphs b ON b.parse_id=p.id
                  LEFT JOIN reader_sections s ON s.id=b.section_id
                  WHERE LOCATE(LOWER(?),LOWER(b.body))>0 AND d.library_id=? AND d.id IN (
                """+String.join(",",Collections.nCopies(documents.size(),"?"))+")";
        if(indexed) { sql+=" AND MATCH(b.body) AGAINST (? IN NATURAL LANGUAGE MODE)>0";args.add(query); }
        sql+=") hits WHERE hit_number<=3 ORDER BY document_id,hit_number";
        var grouped=new HashMap<String,List<Map<String,Object>>>();
        for(var hit:jdbc.queryForList(sql,args.toArray())) grouped.computeIfAbsent((String)hit.get("document_id"),key->new ArrayList<>()).add(hit);
        for(var document:documents) {
            document.put("bodyHits",grouped.getOrDefault((String)document.get("id"),List.of()));
            document.put("nameMatched",((String)document.get("name")).toLowerCase(Locale.ROOT).contains(query.toLowerCase(Locale.ROOT)));
            document.remove("_bodyIndexed");
        }
        return documents;
    }
}
