package com.helpmeread.platform;

import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;
import static org.springframework.http.HttpStatus.*;

@Service
class AccountQuota {
    private final JdbcTemplate db;
    private final int daily;
    private final int storage;
    private final int estimate;
    private final int siteAttempts;
    private final AccountLimits limits;

    AccountQuota(JdbcTemplate db,AccountLimits limits,
                 @Value("${READER_AI_SITE_ATTEMPTS:0}") int siteAttempts,
                 @Value("${READER_AI_DAILY:0}") int daily,
                 @Value("${READER_STORAGE_MB:1024}") int storage,
                 @Value("${READER_AI_ESTIMATE_FEN:0}") int estimate) {
        this.db=db; this.daily=daily; this.storage=storage; this.estimate=estimate;
        this.limits=limits; this.siteAttempts=siteAttempts;
        if (daily<0 || daily>10000 || storage<1 || storage>1000000 || estimate<0)
            throw new IllegalArgumentException("Invalid account quota");
    }

    int daily() { return daily; }
    int storage() { return storage; }
    int estimate() { return estimate; }

    Map<String,Object> usage(String uid) {
        return usage(uid,limits(uid));
    }

    Map<String,Object> limits(String uid) {
        return db.queryForMap("""
            SELECT COALESCE(MAX(storage_mb),?) AS storage, IF(?=0,0,COALESCE(MAX(daily_ai),?)) AS daily,
              MAX(until_at) AS untilAt FROM account_quota WHERE user_id=? AND until_at>NOW(6)
            """,storage,daily,daily,uid);
    }

    Map<String,Object> usage(String uid,Map<String,Object> limits) {
        var data=db.queryForMap("""
            SELECT COUNT(DISTINCT d.id) AS documents,COALESCE(SUM(v.byte_size),0) AS bytes
            FROM libraries l LEFT JOIN documents d ON d.library_id=l.id
            LEFT JOIN document_versions v ON v.document_id=d.id WHERE l.owner_id=?
            """,uid);
        data.putAll(limits);
        data.put("used",db.queryForObject("SELECT COUNT(*) FROM ai_requests WHERE user_id=? AND started>=UTC_DATE()",Long.class,uid));
        return data;
    }

    // Upload and version writes acquire the library lock before their first consistent read.
    void checkStorage(String uid,long size) {
        var row=usage(uid);
        if (((Number)row.get("bytes")).longValue()+size>((Number)row.get("storage")).longValue()*1048576)
            throw new ResponseStatusException(CONFLICT,"存储空间不足。请保留本地副本，释放空间后再试。");
    }

    @Transactional
    public String reserve(SessionAccess.Ticket ticket,String id) {
        String uid=ticket.writer();
        if (id==null) id=UUID.randomUUID().toString();
        if (!id.matches("[a-f0-9-]{36}")) throw new ResponseStatusException(BAD_REQUEST,"请求编号无效。");
        if (db.queryForList("""
            SELECT id FROM users WHERE id=? AND account_state='active' AND security_version=?
              AND email_verified_at IS NOT NULL FOR UPDATE
            """,uid,ticket.version).isEmpty()) throw SessionAccess.expired();
        if (!db.queryForList("SELECT 1 FROM ai_requests WHERE user_id=? AND request_id=?",uid,id).isEmpty())
            throw new ResponseStatusException(CONFLICT,"请求已受理，请检查历史记录。");
        var row=usage(uid);
        if (((Number)row.get("used")).longValue()>=((Number)row.get("daily")).longValue())
            throw new ResponseStatusException(TOO_MANY_REQUESTS,daily==0?"尚未开启 AI 额度。":"今日 AI 额度已用完，UTC 零点刷新。");
        db.update("INSERT INTO ai_requests(user_id,request_id) VALUES(?,?)",uid,id);
        // The provider can bill an attempt even if the result never reaches the reader.
        if (siteAttempts>0) limits.take("ai:site",siteAttempts,86400);
        return id;
    }

    void finish(String uid,String id) {
        if (db.update("UPDATE ai_requests SET finished=TRUE WHERE user_id=? AND request_id=? AND NOT finished",uid,id)!=1)
            throw new ResponseStatusException(CONFLICT,"额度预留已过期。");
    }

    void release(String uid,String id) {
        db.update("DELETE FROM ai_requests WHERE user_id=? AND request_id=? AND NOT finished",uid,id);
    }

    @org.springframework.scheduling.annotation.Scheduled(fixedDelay=300000)
    void cleanup() {
        db.update("DELETE FROM ai_requests WHERE (NOT finished AND started<NOW()-INTERVAL 1 HOUR) OR started<NOW()-INTERVAL 31 DAY");
    }
}
