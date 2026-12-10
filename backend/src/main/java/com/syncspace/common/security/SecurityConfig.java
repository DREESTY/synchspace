package com.syncspace.common.security;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.syncspace.common.web.ProblemResponses;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.security.config.annotation.method.configuration.EnableMethodSecurity;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.oauth2.server.resource.web.BearerTokenResolver;
import org.springframework.security.oauth2.server.resource.web.DefaultBearerTokenResolver;
import org.springframework.security.oauth2.server.resource.web.authentication.BearerTokenAuthenticationFilter;
import org.springframework.security.web.AuthenticationEntryPoint;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.header.writers.ReferrerPolicyHeaderWriter;
import org.springframework.util.AntPathMatcher;

/**
 * Stateless API security. Bearer access tokens (RS256, validated against a live session)
 * authenticate every non-public endpoint. Spring's session-based CSRF is off because bearer tokens
 * are never attached automatically by browsers; the two cookie-authenticated endpoints are guarded
 * by {@link CsrfProtectionFilter} instead.
 */
@Configuration
@EnableMethodSecurity
public class SecurityConfig {

    static final String[] PUBLIC_GET = {
        "/api/v1/health", "/actuator/health", "/actuator/health/**",
        "/v3/api-docs", "/v3/api-docs/**", "/swagger-ui", "/swagger-ui/**", "/swagger-ui.html",
        "/.well-known/jwks.json",
    };

    /** Anonymous auth endpoints; refresh/logout are cookie-authenticated + CSRF-protected. */
    static final String AUTH_PATHS = "/api/v1/auth/**";

    private static final AntPathMatcher MATCHER = new AntPathMatcher();

    @Bean
    SecurityFilterChain apiSecurity(HttpSecurity http, ObjectMapper mapper, SecurityProperties props,
            SessionJwtAuthenticationConverter converter) throws Exception {
        AuthenticationEntryPoint entryPoint = (req, res, ex) -> {
            res.setHeader("WWW-Authenticate", "Bearer");
            ProblemResponses.write(res, mapper, HttpStatus.UNAUTHORIZED, "UNAUTHENTICATED",
                    "Authentication is required.");
        };
        http.csrf(AbstractHttpConfigurer::disable)
                .httpBasic(AbstractHttpConfigurer::disable)
                .formLogin(AbstractHttpConfigurer::disable)
                .logout(AbstractHttpConfigurer::disable)
                .requestCache(AbstractHttpConfigurer::disable)
                .anonymous(a -> {})
                .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                .headers(h -> h
                        .frameOptions(f -> f.deny())
                        .contentTypeOptions(c -> {})
                        .referrerPolicy(r -> r.policy(ReferrerPolicyHeaderWriter.ReferrerPolicy.NO_REFERRER)))
                .authorizeHttpRequests(a -> a
                        .requestMatchers(HttpMethod.GET, PUBLIC_GET).permitAll()
                        .requestMatchers(HttpMethod.POST, AUTH_PATHS).permitAll()
                        // Anyone holding an invitation link may see what it is for before signing in.
                        .requestMatchers(HttpMethod.POST, "/api/v1/invitations/preview").permitAll()
                        .requestMatchers("/error").permitAll()
                        .anyRequest().authenticated())
                .oauth2ResourceServer(o -> o
                        .bearerTokenResolver(bearerTokenResolver())
                        .authenticationEntryPoint(entryPoint)
                        .jwt(j -> j.jwtAuthenticationConverter(converter)))
                .addFilterBefore(new CsrfProtectionFilter(props.allowedOrigins(), mapper),
                        BearerTokenAuthenticationFilter.class)
                .exceptionHandling(e -> e
                        .authenticationEntryPoint(entryPoint)
                        .accessDeniedHandler((req, res, ex) -> ProblemResponses.write(
                                res, mapper, HttpStatus.FORBIDDEN, "FORBIDDEN",
                                "You do not have access to this resource.")));
        return http.build();
    }

    /**
     * Bearer tokens are read only from the Authorization header (never query/form), and ignored on
     * public and /auth endpoints so a stale token in the browser can't break login or refresh.
     */
    static BearerTokenResolver bearerTokenResolver() {
        DefaultBearerTokenResolver delegate = new DefaultBearerTokenResolver();
        return (HttpServletRequest request) -> {
            String path = request.getRequestURI();
            if (MATCHER.match(AUTH_PATHS, path)) return null;
            for (String p : PUBLIC_GET) {
                if (MATCHER.match(p, path)) return null;
            }
            return delegate.resolve(request);
        };
    }
}
