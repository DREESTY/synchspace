package com.syncspace.common.time;

import java.time.Clock;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
public class ClockConfig {

    /** Injected everywhere time matters, so expiry logic is testable. */
    @Bean
    Clock clock() {
        return Clock.systemUTC();
    }
}
