package com.syncspace.common.security;

import static org.assertj.core.api.Assertions.assertThat;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.servlet.http.Cookie;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

class CsrfProtectionFilterTest {

    final CsrfProtectionFilter filter = new CsrfProtectionFilter(List.of("http://localhost:3000"), new ObjectMapper());

    private MockHttpServletResponse run(String path, String origin, String header, String cookie) throws Exception {
        MockHttpServletRequest req = new MockHttpServletRequest("POST", path);
        if (origin != null) req.addHeader("Origin", origin);
        if (header != null) req.addHeader("X-CSRF-Token", header);
        if (cookie != null) req.setCookies(new Cookie("ss_csrf", cookie));
        MockHttpServletResponse res = new MockHttpServletResponse();
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(req, res, chain);
        if (chain.getRequest() != null) res.setStatus(299); // reached the controller
        return res;
    }

    @Test
    void allowsMatchingOriginAndDoubleSubmitToken() throws Exception {
        assertThat(run("/api/v1/auth/refresh", "http://localhost:3000", "tok", "tok").getStatus()).isEqualTo(299);
        assertThat(run("/api/v1/auth/logout", "http://localhost:3000", "tok", "tok").getStatus()).isEqualTo(299);
    }

    @Test
    void rejectsMissingOrForeignOrigin() throws Exception {
        assertThat(run("/api/v1/auth/refresh", null, "tok", "tok").getStatus()).isEqualTo(403);
        assertThat(run("/api/v1/auth/refresh", "https://evil.example", "tok", "tok").getStatus()).isEqualTo(403);
        assertThat(run("/api/v1/auth/refresh", "http://localhost:3000.evil.example", "tok", "tok").getStatus())
                .isEqualTo(403);
    }

    @Test
    void rejectsMissingOrMismatchedToken() throws Exception {
        assertThat(run("/api/v1/auth/refresh", "http://localhost:3000", null, "tok").getStatus()).isEqualTo(403);
        assertThat(run("/api/v1/auth/refresh", "http://localhost:3000", "tok", null).getStatus()).isEqualTo(403);
        assertThat(run("/api/v1/auth/refresh", "http://localhost:3000", "tok", "other").getStatus()).isEqualTo(403);
        MockHttpServletResponse res = run("/api/v1/auth/logout", "http://localhost:3000", "", "");
        assertThat(res.getStatus()).isEqualTo(403);
        assertThat(res.getContentAsString()).contains("\"code\":\"CSRF_FAILED\"");
    }

    @Test
    void ignoresOtherPaths() throws Exception {
        assertThat(run("/api/v1/auth/login", null, null, null).getStatus()).isEqualTo(299);
    }
}
