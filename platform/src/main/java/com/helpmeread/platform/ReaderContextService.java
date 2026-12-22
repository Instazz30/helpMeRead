package com.helpmeread.platform;

import java.security.SecureRandom;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import org.springframework.stereotype.Service;
import tools.jackson.databind.ObjectMapper;

/** A request-scoped capability, never a user-supplied account/document identifier. */
@Service
public class ReaderContextService {
    public static final class Grant {
        final SessionAccess.Ticket ticket;
        final String document;
        final long parse;
        final Instant expires=Instant.now().plusSeconds(300);
        final Set<Long> anchors=new HashSet<>();
        final Map<Long,List<String>> excerpts=new HashMap<>();
        final List<Map<String,Object>> trace=new ArrayList<>();
        int calls,characters;
        Grant(SessionAccess.Ticket ticket,String document,long parse) { this.ticket=ticket;this.document=document;this.parse=parse; }
        public Set<Long> anchors() { return Set.copyOf(anchors); }
        public boolean provides(long anchor,String text) { return excerpts.getOrDefault(anchor,List.of()).stream().anyMatch(excerpt->excerpt.contains(text)); }
        public List<Map<String,Object>> trace() { return List.copyOf(trace); }
    }
    public record Opened(String id,Grant grant,DocumentTextService.Meta metadata) {}
    public record Arguments(String query,Long section_id,Integer offset,Integer limit,List<Long> anchor_ids,Integer first_order,Integer count,String focus,Integer text_offset,Integer max_chars,String mode) {}
    private final Map<String,Grant> grants=new ConcurrentHashMap<>();
    private final SecureRandom random=new SecureRandom();
    private final DocumentTextService text;
    private final ObjectMapper json;
    private final SessionAccess access;
    public ReaderContextService(DocumentTextService text,ObjectMapper json, SessionAccess access) { this.access=access;this.text=text;this.json=json; }
    public Opened open(SessionAccess.Ticket ticket,String document,long parse) {
        grants.entrySet().removeIf(entry->entry.getValue().expires.isBefore(Instant.now()));
        access.require(ticket);
        var metadata=text.metadata(ticket.userId,document,parse);
        byte[] secret=new byte[32];random.nextBytes(secret);String id=HexFormat.of().formatHex(secret);
        var grant=new Grant(ticket,document,parse);grants.put(id,grant);return new Opened(id,grant,metadata);
    }
    public void close(String id) { grants.remove(id); }
    public Object call(String id,String name,Map<String,Object> input) {
        var grant=grants.get(id);
        if(grant==null || grant.expires.isBefore(Instant.now())) throw LibraryService.missing();
        synchronized(grant) {
            access.require(grant.ticket);
            text.authorize(grant.ticket.userId,grant.document,grant.parse);
            if(++grant.calls>18 || grant.characters>=36000) throw DocumentTextService.bad("本次原文读取已达到预算，请根据已读材料回答。");
            var args=json.convertValue(input,Arguments.class);
            int offset=bounded(args.offset(),0,0,100000);
            List<Map<String,Object>> rows;
            switch(name) {
                case "list_sections" -> rows=text.sections(grant.parse,offset,bounded(args.limit(),40,1,80));
                case "search_document" -> {
                    if(args.query()==null || args.query().isBlank() || args.query().length()>200) throw DocumentTextService.bad("请输入有效的检索词。");
                    rows=text.search(grant.parse,args.query(),args.section_id(),offset,bounded(args.limit(),6,1,20),"definition".equals(args.mode()));
                }
                case "read_passages" -> {
                    if(args.anchor_ids()!=null && (args.anchor_ids().size()>12 || args.anchor_ids().stream().anyMatch(value->value==null || value<1))) throw DocumentTextService.bad("原文段落范围无效。");
                    String focus=args.focus()==null?"":args.focus();if(focus.length()>200) throw DocumentTextService.bad("定位文本过长。");
                    int count=bounded(args.count(),4,1,12),chars=bounded(args.max_chars(),1600,100,4000);
                    if(args.anchor_ids()!=null) count=Math.max(count,new HashSet<>(args.anchor_ids()).size());
                    rows=text.read(grant.parse,args.anchor_ids(),bounded(args.first_order(),1,1,200000),count,args.section_id(),focus,bounded(args.text_offset(),0,0,8000000),Math.min(chars,Math.max(100,(36000-grant.characters)/count)));
                }
                case "read_short_document" -> rows=text.shortDocument(grant.parse);
                default -> throw DocumentTextService.bad("不支持的原文工具。");
            }
            int size=json.writeValueAsString(rows).length();
            if(grant.characters+size>42000) throw DocumentTextService.bad("原文读取超出预算，请缩小范围。");
            grant.characters+=size;
            var returned=new ArrayList<Long>();
            for(var row:rows) if(row.get("anchor_id") instanceof Number anchor) {
                grant.anchors.add(anchor.longValue());returned.add(anchor.longValue());
                if(row.get("normalized_text") instanceof String excerpt) grant.excerpts.computeIfAbsent(anchor.longValue(),key->new ArrayList<>()).add(excerpt);
            }
            var trace=new LinkedHashMap<String,Object>();trace.put("tool",name);trace.put("characters",size);trace.put("anchors",returned);
            if(args.query()!=null) trace.put("query",args.query());if(args.section_id()!=null) trace.put("section_id",args.section_id());
            grant.trace.add(trace);
            access.require(grant.ticket);
            if (grants.get(id) != grant || grant.expires.isBefore(Instant.now())) throw LibraryService.missing();
            return Map.of("items",rows,"remaining_characters",Math.max(0,36000-grant.characters));
        }
    }
    private static int bounded(Integer value,int fallback,int min,int max) {
        int number=value==null?fallback:value;if(number<min || number>max) throw DocumentTextService.bad("原文工具参数超出范围。");return number;
    }
}
