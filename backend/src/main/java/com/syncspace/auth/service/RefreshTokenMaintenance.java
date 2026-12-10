package com.syncspace.auth.service;

import net.javacrumbs.shedlock.spring.annotation.SchedulerLock;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

/**
 * Clears sealed refresh-token successors once their retry window has ended, so a live refresh
 * token never stays (even encrypted) in the database longer than the window plus one interval.
 */
@Component
public class RefreshTokenMaintenance {

    private static final Logger log = LoggerFactory.getLogger(RefreshTokenMaintenance.class);
    private final RefreshService refresh;

    public RefreshTokenMaintenance(RefreshService refresh) {
        this.refresh = refresh;
    }

    @Scheduled(fixedDelayString = "${syncspace.security.session.retry-sweep-interval:PT1M}", initialDelayString = "PT30S")
    @SchedulerLock(name = "refresh-retry-sweep", lockAtMostFor = "PT5M")
    public void sweep() {
        int cleared = refresh.clearExpiredRetryState();
        if (cleared > 0) log.debug("Cleared {} expired refresh retry states", cleared);
    }
}
