package com.syncspace.collab;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.syncspace.common.web.ProblemResponses;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.core.annotation.Order;
import org.springframework.http.HttpStatus;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.access.intercept.AuthorizationFilter;

/**
 * The service-to-service channel ({@code /internal/**}) has its own filter chain, ahead of the
 * public API's: only the collab service token is accepted, never a user's bearer token or cookie.
 * The Next.js proxy forwards {@code /api/**} only, so browsers cannot reach these paths through it.
 */
@Configuration
@EnableConfigurationProperties(CollabProperties.class)
class CollabSecurityConfig {

    @Bean
    @Order(1)
    SecurityFilterChain collabInternalSecurity(HttpSecurity http, ObjectMapper mapper, CollabProperties props)
            throws Exception {
        http.securityMatcher("/internal/**")
                .csrf(AbstractHttpConfigurer::disable)
                .httpBasic(AbstractHttpConfigurer::disable)
                .formLogin(AbstractHttpConfigurer::disable)
                .logout(AbstractHttpConfigurer::disable)
                .requestCache(AbstractHttpConfigurer::disable)
                .anonymous(AbstractHttpConfigurer::disable)
                .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .addFilterBefore(new ServiceTokenFilter(props.serviceToken(), mapper), AuthorizationFilter.class)
                .authorizeHttpRequests(a -> a.anyRequest().hasRole(ServiceTokenFilter.ROLE))
                .exceptionHandling(e -> e
                        .authenticationEntryPoint((req, res, ex) -> ProblemResponses.write(res, mapper,
                                HttpStatus.UNAUTHORIZED, "UNAUTHENTICATED", "Authentication is required."))
                        .accessDeniedHandler((req, res, ex) -> ProblemResponses.write(res, mapper,
                                HttpStatus.FORBIDDEN, "FORBIDDEN", "You do not have access to this resource.")));
        return http.build();
    }
}
