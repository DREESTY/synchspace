package com.syncspace.support;

import com.syncspace.common.security.AuthenticatedUser;
import com.syncspace.common.security.CurrentUser;
import java.util.Map;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

/** Test-only protected endpoint (lives in test sources, so it never ships). */
@RestController
public class WhoAmITestController {

    @GetMapping("/api/v1/test/whoami")
    public Map<String, String> whoami() {
        AuthenticatedUser u = CurrentUser.require();
        return Map.of("userId", u.userId().toString(), "sessionId", u.sessionId().toString());
    }
}
