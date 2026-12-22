package com.helpmeread.platform;

import java.io.IOException;
import java.nio.file.Path;
import javax.sql.DataSource;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.flywaydb.core.Flyway;
import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.context.annotation.Bean;

@SpringBootApplication
@org.springframework.scheduling.annotation.EnableScheduling
public class ReaderPlatform {
    public static void main(String[] args) throws Exception {
        if (args.length > 0 && args[0].equals("recovery")) {
            RecoveryTool.run(args);
            return;
        }
        boolean preflight = args.length > 0 && args[0].equals("preflight");
        for (int i = preflight ? 1 : 0; i < args.length; i++) {
            if (!args[i].startsWith("--") || args[i].startsWith("--preflight")) {
                System.err.println("Usage: java -jar reader-platform.jar [preflight] [--name=value ...]");
                System.exit(2);
            }
        }
        var app = new SpringApplication(ReaderPlatform.class);
        if (preflight) app.setBannerMode(org.springframework.boot.Banner.Mode.OFF);
        // Resolve the same Boot configuration for both paths. Stop before refresh, even on success
        // for preflight, so no datasource, Flyway, web listener or scheduled task can be created.
        app.addInitializers(context -> {
            var checks = new DeploymentChecks(context.getEnvironment());
            if (!checks.validate()) System.exit(2);
            if (preflight) {
                System.out.println("PREFLIGHT OK " + checks.mode());
                System.exit(0);
            }
        });
        app.run(args);
    }

    @Bean
    DeletionLedger ledger(Flyway flyway, JdbcTemplate db, @Value("${reader.storage}") Path storage,
                          @Value("${READER_DELETION_LEDGER:}") String root) throws IOException {
        var ledger = new DeletionLedger(db,storage,root.isBlank() ? storage.resolveSibling("deletion-ledger") : Path.of(root));
        ledger.start();
        return ledger;
    }

    @Bean({"taskScheduler", "backgroundScheduler"})
    org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler background() {
        var scheduler = new org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler();
        scheduler.setPoolSize(3);
        return scheduler;
    }

    @Bean
    Flyway flyway(DataSource dataSource) {
        Flyway flyway = Flyway.configure().dataSource(dataSource).load();
        flyway.migrate();
        return flyway;
    }
}
