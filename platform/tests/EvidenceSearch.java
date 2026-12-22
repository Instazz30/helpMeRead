import com.helpmeread.platform.DocumentTextService;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import tools.jackson.databind.ObjectMapper;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.util.Arrays;

/** Stdin/stdout adapter for the synthetic evidence probe. No application server or accounts. */
public class EvidenceSearch {
    public static void main(String[] args) throws Exception {
        int port = Integer.parseInt(args[0]);
        var db = new JdbcTemplate(new DriverManagerDataSource(
                "jdbc:mysql://127.0.0.1:" + port + "/reader_platform?allowPublicKeyRetrieval=true",
                "reader", System.getenv("EVAL_DB_PASSWORD")));
        var json = new ObjectMapper();
        var service = new DocumentTextService(db, null, null, json);
        db.execute("CREATE TABLE reader_sections (id BIGINT PRIMARY KEY, title TEXT, start_order INT, end_order INT)");
        db.execute("""
                CREATE TABLE reader_paragraphs (
                    id BIGINT PRIMARY KEY, parse_id BIGINT NOT NULL, reading_order INT NOT NULL,
                    section_id BIGINT, body LONGTEXT NOT NULL, UNIQUE(parse_id,reading_order),
                    FULLTEXT INDEX paragraphs_ngram (body) WITH PARSER ngram
                ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
                """);
        var in = new BufferedReader(new InputStreamReader(System.in, java.nio.charset.StandardCharsets.UTF_8));
        var rows = json.readValue(in.readLine(), String[].class);
        for (int i = 0; i < rows.length; i++) {
            db.update("INSERT INTO reader_paragraphs (id,parse_id,reading_order,body) VALUES (?,1,?,?)",
                    i + 1, i + 1, rows[i]);
        }
        if (rows.length != 93 || !db.queryForList("SELECT body FROM reader_paragraphs ORDER BY id", String.class)
                .equals(Arrays.asList(rows)) || db.queryForObject("SELECT @@ngram_token_size", Integer.class) != 2) {
            throw new IllegalStateException("Unexpected fixture or ngram size");
        }
        System.out.println("ready");
        for (String line; (line = in.readLine()) != null;) {
            var a = json.readTree(line);
            if (a.has("query")) {
                System.out.println(json.writeValueAsString(service.search(
                        1, a.get("query").asString(), null, 0, a.get("limit").asInt(), false)));
            } else {
                var ids = Arrays.asList(json.treeToValue(a.get("anchor_ids"), Long[].class));
                System.out.println(json.writeValueAsString(service.read(
                        1, ids, 1, ids.size(), null, a.get("focus").asString(), 0, a.get("max_chars").asInt())));
            }
        }
    }
}
