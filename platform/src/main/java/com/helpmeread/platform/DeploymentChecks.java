package com.helpmeread.platform;

import jakarta.mail.internet.AddressException;
import jakarta.mail.internet.InternetAddress;
import java.io.IOException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import org.springframework.core.env.Environment;

/** Read-only checks on Boot's resolved configuration. Diagnostics never include input or exceptions. */
final class DeploymentChecks {
    private final Environment env;
    private final Map<String,String> errors = new LinkedHashMap<>();
    private final Map<String,Path> directories = new LinkedHashMap<>();
    private final String mode;
    private final boolean production;

    DeploymentChecks(Environment env) {
        this.env = env;
        mode = get("READER_MODE", "development");
        production = mode.equals("production");
    }

    String mode() { return mode; }

    boolean validate() {
        if (!Set.of("development","test","production").contains(mode)
                || !mode.equals(System.getenv().getOrDefault("READER_MODE", "development")))
            error("READER_MODE", "必须为 development、test 或 production，不能覆盖环境中的模式");
        if (!get("server.address", "").equals("127.0.0.1"))
            error("READER_BIND_ADDRESS", "服务只监听 127.0.0.1，由同机代理提供外部入口");
        // The boundary must see the socket peer and the original, unprocessed headers.
        if (!get("server.forward-headers-strategy","").equalsIgnoreCase("none"))
            error("server.forward-headers-strategy", "必须为 none，转发信息由应用统一核验");
        for (String header : new String[]{"remote-ip-header","protocol-header","host-header","port-header"}) {
            String name = "server.tomcat.remoteip." + header;
            if (env.containsProperty(name)) error(name, "请移除容器级转发头配置");
        }
        int port = number("READER_PORT", get("server.port", ""), 1, 65535);
        database();
        mail();
        management();
        flag("READER_SELF_SIGNUP","false");
        number("READER_AI_SITE_ATTEMPTS", get("READER_AI_SITE_ATTEMPTS","0"), 0, 1000000);
        serviceCredentials();
        URI agent = origin(production ? explicit("READER_AGENT_URL", "reader.agent-url") : get("reader.agent-url", ""));
        if (agent == null || !"127.0.0.1".equals(agent.getHost()) || agent.getPort()<1 || agent.getPort()==port)
            error("READER_AGENT_URL", "填写 127.0.0.1 的独立端口，内置 Agent 使用 HTTP");
        if (production) {
            proxyCredential("READER_PROXY_TOKEN");
            directory("READER_STORAGE", explicit("READER_STORAGE", "reader.storage"));
            directory("READER_DELETION_LEDGER");
            directory("READER_ADMIN_ALERT_DIR");
            if (flag("READER_AI_TRACE", "true"))
                directory("READER_AI_TRACE_DIR");
        }
        number("READER_AI_DAILY", production ? required("READER_AI_DAILY") : get("READER_AI_DAILY","0"), 0, 10000);
        number("READER_STORAGE_MB", get("READER_STORAGE_MB","1024"), 1, 1000000);
        number("READER_AI_ESTIMATE_FEN", get("READER_AI_ESTIMATE_FEN","0"), 0, Integer.MAX_VALUE);
        errors.forEach((name, reason) -> System.err.println(name + " · " + reason));
        return errors.isEmpty();
    }

    private static final Pattern MYSQL = Pattern.compile("jdbc:mysql://127\\.0\\.0\\.1:([0-9]+)/[A-Za-z0-9_]+\\?([^#\\s]+)");

    private void database() {
        if (!production) {
            if (get("spring.datasource.password", "").isBlank()) error("READER_DB_PASSWORD", "请配置数据库密码");
            return;
        }
        // The offline invitation and handover tools address this same local MySQL schema.
        String url = explicit("READER_DB_URL", "spring.datasource.url");
        explicit("READER_DB_USER", "spring.datasource.username");
        explicit("READER_DB_PASSWORD", "spring.datasource.password");
        var db = MYSQL.matcher(url);
        if (!db.matches()) {
            error("READER_DB_URL", "填写本机 MySQL JDBC 地址、端口、库名和 UTC 参数");
        } else {
            number("READER_DB_URL", db.group(1), 1, 65535);
            var options = new java.util.TreeMap<String,String>(String.CASE_INSENSITIVE_ORDER);
            for (String item : db.group(2).split("&", -1)) {
                String[] pair = item.split("=", 2);
                if (pair.length!=2 || !pair[0].matches("[A-Za-z0-9]+") || options.put(pair[0],pair[1])!=null)
                    error("READER_DB_URL", "请检查连接参数格式并移除重复项");
            }
            if (!"UTC".equals(options.get("connectionTimeZone")) ||
                    !"true".equals(options.get("forceConnectionTimeZoneToSession")))
                error("READER_DB_URL", "须配置 connectionTimeZone=UTC 和 forceConnectionTimeZoneToSession=true");
            if (options.containsKey("user") || options.containsKey("password"))
                error("READER_DB_URL", "数据库凭据须单独注入");
        }
        for (String key : new String[]{"jdbc-url","username","password","data-source-class-name"})
            if (env.containsProperty("spring.datasource.hikari." + key))
                error("spring.datasource.hikari." + key, "不可另行覆盖生产数据库连接");
    }

    private void proxyCredential(String name) {
        String value = explicit(name, name);
        if (!value.matches("[a-fA-F0-9]{64}"))
            error(name, "使用独立的 32 字节随机代理凭据，编码为 64 位十六进制");
        for (String other : new String[]{"READER_AGENT_TOKEN","READER_CALLBACK_TOKEN","READER_CALLBACK_TOKEN_PREVIOUS",
                "READER_ADMIN_KEY","READER_SECURITY_KEY","READER_DB_PASSWORD","READER_SMTP_PASSWORD","READER_PROXY_TOKEN"})
            if (!other.equals(name) && value.equalsIgnoreCase(get(other,"")))
                error(name, "代理凭据不能复用其他凭据");
    }

    private URI httpsSite(String name) {
        URI url = origin(explicit(name, name));
        if (url == null || !"https".equals(url.getScheme()) || !url.getHost().matches("(?i).+\\.[a-z][a-z0-9-]*")
                || url.getHost().toLowerCase(java.util.Locale.ROOT).endsWith(".localhost"))
            error(name, "填写固定的 HTTPS 域名来源，不含路径或凭据");
        return url;
    }

    private void mail() {
        URI url = origin(get("READER_PUBLIC_URL", "http://127.0.0.1:8080"));
        boolean pickup = env.containsProperty("READER_MAIL_DIR");
        if (production) {
            if (pickup) error("READER_MAIL_DIR", "生产环境禁止配置模拟邮箱");
        } else if (url == null || !"127.0.0.1".equals(url.getHost()) || !pickup && !"https".equals(url.getScheme())) {
            error("READER_PUBLIC_URL", "本机使用 127.0.0.1 来源，SMTP 需要 HTTPS");
        }
        if (production || !pickup) {
            if (!get("reader.secure-cookie","").equals("true"))
                error("READER_SECURE_COOKIE", "真实邮件须启用 Secure Cookie");
            String host = required("READER_SMTP_HOST");
            URI smtp = origin("https://" + host);
            if (smtp == null || !host.equals(smtp.getHost()))
                error("READER_SMTP_HOST", "只填写主机名，端口单独配置");
            number("READER_SMTP_PORT", get("READER_SMTP_PORT","587"), 1, 65535);
            required("READER_SMTP_USER");
            required("READER_SMTP_PASSWORD");
            if (!email(required("READER_SMTP_FROM"))) error("READER_SMTP_FROM", "填写单个有效发件地址");
        } else {
            if (!localMailbox(required("READER_MAIL_DIR")) || env.containsProperty("READER_SMTP_HOST"))
                error("READER_MAIL_DIR", "模拟收件目录须可用或可新建，与 SMTP 互斥");
            if (!Set.of("true","false").contains(get("reader.secure-cookie","")))
                error("READER_SECURE_COOKIE", "请指定 true 或 false");
        }
    }

    private static boolean localMailbox(String value) {
        try {
            Path path = Path.of(value).toAbsolutePath();
            // SecurityMail changes permissions on the final directory. A parent such as macOS /tmp
            // can legitimately be a link, but never follow one at the target itself.
            if (Files.isSymbolicLink(path)) return false;
            while (path != null && Files.notExists(path, LinkOption.NOFOLLOW_LINKS)) path = path.getParent();
            return path != null && Files.isDirectory(path) && Files.isWritable(path) && Files.isExecutable(path);
        } catch (IllegalArgumentException | SecurityException invalid) {
            return false;
        }
    }

    private void management() {
        boolean enabled = flag("READER_ADMIN_ENABLED", production ? "" : "true");
        boolean writes = flag("READER_ADMIN_WRITES", production ? "" : "true");
        if (production && !enabled && writes) error("READER_ADMIN_WRITES", "管理关闭时请同时关闭管理写入");
        String signing = required("READER_SECURITY_KEY");
        String admin = get("READER_ADMIN_KEY", "");
        if (!signing.matches("[A-Fa-f0-9]{64}"))
            error("READER_SECURITY_KEY", "填写 64 位十六进制邮件密钥");
        if ((production && enabled || !admin.isEmpty())
                && (!admin.matches("[A-Fa-f0-9]{64}") || admin.equalsIgnoreCase(signing)))
            error("READER_ADMIN_KEY", "启用管理须使用独立的 64 位十六进制密钥");
        if (get("READER_APPEAL_CONTACT","").length()>120) error("READER_APPEAL_CONTACT", "最多 120 字符");
        if (!production) return;
        explicit("READER_ADMIN_ENABLED", "READER_ADMIN_ENABLED");
        explicit("READER_ADMIN_WRITES", "READER_ADMIN_WRITES");
        URI site = httpsSite("READER_PUBLIC_URL");
        if (enabled || env.containsProperty("READER_ADMIN_URL") || env.containsProperty("READER_ADMIN_PROXY_TOKEN")) {
            URI adminSite = httpsSite("READER_ADMIN_URL");
            if (site != null && adminSite != null && site.getHost().equalsIgnoreCase(adminSite.getHost()))
                error("READER_ADMIN_URL", "管理入口须使用独立域名，仅更换端口无效");
            proxyCredential("READER_ADMIN_PROXY_TOKEN");
        }
        String contact = required("READER_APPEAL_CONTACT");
        if (!email(contact)) error("READER_APPEAL_CONTACT", "填写站外申诉邮箱");
    }

    private void serviceCredentials() {
        String agent = production ? explicit("READER_AGENT_TOKEN", "reader.agent-token") : get("reader.agent-token","");
        if (production || !agent.isEmpty()) serviceToken("READER_AGENT_TOKEN", agent);
        if (production) {
            for (String name : new String[]{"DEEPSEEK_API_KEY","READER_AGENT_TOKEN_PREVIOUS","READER_AGENT_TOKEN_PREVIOUS_UNTIL"})
                if (env.containsProperty(name)) error(name, "仅供 Agent 使用，请从 Java 环境移除");
        }
        String name = "READER_CALLBACK_TOKEN";
        String previous = name + "_PREVIOUS";
        String until = previous + "_UNTIL";
        boolean rotate = env.containsProperty(previous) || env.containsProperty(until);
        if (!production && !rotate && !env.containsProperty(name)) return; // legacy local pair
        String callback = production ? explicit(name,name) : required(name);
        serviceToken(name,callback);
        if (callback.equalsIgnoreCase(agent)) error(name,"回调与正向调用必须使用不同凭据");
        if (!rotate) return;
        String old = production ? explicit(previous,previous) : required(previous);
        serviceToken(previous,old);
        if (old.equalsIgnoreCase(agent) || old.equalsIgnoreCase(callback))
            error(previous,"上一枚回调凭据必须独立");
        String deadline = production ? explicit(until,until) : required(until);
        long now = java.time.Instant.now().getEpochSecond();
        long end = deadline.matches("[0-9]{1,11}") ? Long.parseLong(deadline) : 0;
        if (end<=now || end>now+86400) error(until,"指定未来 24 小时内的 Unix 秒，过期后移除旧凭据和期限");
    }

    private void serviceToken(String name, String value) {
        if (!value.matches("[!-~]{32,}")) error(name,"请使用至少 32 位可见 ASCII 随机凭据");
        for (String other : new String[]{"READER_SECURITY_KEY","READER_ADMIN_KEY","READER_PROXY_TOKEN",
                "READER_SMTP_PASSWORD","spring.datasource.password"})
            if (!value.isEmpty() && value.equalsIgnoreCase(get(other,""))) error(name,"内部服务凭据不能复用其他密钥或密码");
    }

    private static boolean email(String address) {
        try {
            var mail = new InternetAddress(address, true);
            mail.validate();
            return address.equals(mail.getAddress()) && !mail.isGroup() && address.chars().noneMatch(Character::isISOControl);
        } catch (AddressException invalid) {
            return false;
        }
    }

    private static URI origin(String value) {
        try {
            URI url = URI.create(value);
            if (url.getHost()!=null && ("http".equals(url.getScheme()) || "https".equals(url.getScheme()))
                    && url.getUserInfo()==null && url.getRawPath().isEmpty() && !value.endsWith(":")
                    && url.getQuery()==null && url.getFragment()==null && url.getPort()!=0 && url.getPort()<=65535)
                return url;
        } catch (IllegalArgumentException invalid) {
            // URI exceptions contain the original input.
        }
        return null;
    }

    private void directory(String name) {
        directory(name, explicit(name, name));
    }

    private void directory(String name, String value) {
        try {
            Path path = Path.of(value);
            if (!path.isAbsolute() || !path.equals(path.normalize()) || !Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS)
                    || !Files.isReadable(path) || !Files.isWritable(path) || !Files.isExecutable(path)) {
                error(name, "需要已存在、可读写及进入的绝对目录，末级不能是符号链接");
                return;
            }
            if (name.equals("READER_ADMIN_ALERT_DIR") &&
                    !Files.getPosixFilePermissions(path).equals(PosixFilePermissions.fromString("rwx------")))
                error(name, "独立告警目录权限须为 0700");
            Path real = path.toRealPath();
            for (var previous : directories.entrySet()) {
                Path other = previous.getValue();
                if (real.startsWith(other) || other.startsWith(real) || Files.isSameFile(real, other))
                    error(name, "目录不可与 " + previous.getKey() + " 重合或嵌套");
            }
            directories.put(name, real);
        } catch (IOException | RuntimeException invalid) {
            error(name, "无法核对目录或权限");
        }
    }

    private String get(String name, String fallback) {
        try {
            return env.getProperty(name, fallback);
        } catch (RuntimeException unresolved) {
            error(name, "无法解析配置，请检查环境变量");
            return "";
        }
    }

    private String required(String name) {
        String value = get(name, "");
        if (value.isBlank()) error(name, "请显式配置非空值");
        return value;
    }

    private String explicit(String name, String property) {
        String value = get(property, "");
        if (value.isBlank() || !value.equals(System.getenv(name)) || !value.equals(get(name, "")))
            error(name, "请显式注入环境变量并核对实际生效的 " + property);
        return value;
    }

    private boolean flag(String name, String fallback) {
        String value = get(name, fallback);
        if (!value.equals("true") && !value.equals("false")) error(name, "显式指定 true 或 false");
        return value.equals("true");
    }

    private int number(String name, String value, int min, int max) {
        try {
            int n = Integer.parseInt(value);
            if (n >= min && n <= max) return n;
        } catch (NumberFormatException invalid) {
            // Report the permitted range only.
        }
        error(name, "填写 " + min + " 到 " + max + " 之间的整数");
        return -1;
    }

    private void error(String name, String reason) {
        errors.putIfAbsent(name, reason);
    }
}
