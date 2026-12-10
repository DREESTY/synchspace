package com.syncspace.auth.api;

import com.syncspace.auth.api.AuthDtos.AcceptedResponse;
import com.syncspace.auth.api.AuthDtos.AuthResponse;
import com.syncspace.auth.api.AuthDtos.EmailRequest;
import com.syncspace.auth.api.AuthDtos.LoginRequest;
import com.syncspace.auth.api.AuthDtos.RegisterRequest;
import com.syncspace.auth.api.AuthDtos.ResetPasswordRequest;
import com.syncspace.auth.api.AuthDtos.TokenRequest;
import com.syncspace.auth.api.AuthDtos.VerifyEmailResponse;
import com.syncspace.auth.service.AuthCookies;
import com.syncspace.auth.service.EmailVerificationService;
import com.syncspace.auth.service.LoginService;
import com.syncspace.auth.service.PasswordResetService;
import com.syncspace.auth.service.RefreshService;
import com.syncspace.auth.service.RegistrationService;
import com.syncspace.auth.service.RequestContext;
import com.syncspace.auth.service.SessionIssuer;
import com.syncspace.auth.service.UserSummaries;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.user.domain.User;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.validation.Valid;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/auth")
public class AuthController {

    static final String REGISTER_ACCEPTED =
            "If this email can be used, we've sent a verification link. Check your inbox to finish signing up.";
    static final String RESEND_ACCEPTED =
            "If an unverified account exists for this email, we've sent a new verification link.";
    static final String FORGOT_ACCEPTED =
            "If an account exists for this email, we've sent a link to reset your password.";

    private final RegistrationService registration;
    private final EmailVerificationService verification;
    private final LoginService login;
    private final RefreshService refresh;
    private final PasswordResetService passwordReset;
    private final AuthCookies cookies;
    private final ClientInfo clientInfo;
    private final UserSummaries summaries;

    public AuthController(RegistrationService registration, EmailVerificationService verification, LoginService login,
            RefreshService refresh, PasswordResetService passwordReset, AuthCookies cookies, ClientInfo clientInfo,
            UserSummaries summaries) {
        this.registration = registration;
        this.verification = verification;
        this.login = login;
        this.refresh = refresh;
        this.passwordReset = passwordReset;
        this.cookies = cookies;
        this.clientInfo = clientInfo;
        this.summaries = summaries;
    }

    private RequestContext ctx(HttpServletRequest request) {
        return new RequestContext(clientInfo.ipHash(request), clientInfo.userAgent(request));
    }

    @PostMapping("/register")
    public ResponseEntity<AcceptedResponse> register(@Valid @RequestBody RegisterRequest body, HttpServletRequest request) {
        registration.register(body, ctx(request));
        return ResponseEntity.accepted().body(new AcceptedResponse(REGISTER_ACCEPTED));
    }

    @PostMapping("/verify-email")
    public VerifyEmailResponse verifyEmail(@Valid @RequestBody TokenRequest body, HttpServletRequest request) {
        return new VerifyEmailResponse(verification.verify(body.token(), ctx(request)));
    }

    @PostMapping("/resend-verification")
    public ResponseEntity<AcceptedResponse> resend(@Valid @RequestBody EmailRequest body, HttpServletRequest request) {
        verification.resend(body.email(), ctx(request));
        return ResponseEntity.accepted().body(new AcceptedResponse(RESEND_ACCEPTED));
    }

    @PostMapping("/login")
    public ResponseEntity<AuthResponse> login(@Valid @RequestBody LoginRequest body, HttpServletRequest request,
            HttpServletResponse response) {
        LoginService.Result result = login.login(body, ctx(request));
        return withSession(result.issued(), result.user(), response);
    }

    @PostMapping("/refresh")
    public ResponseEntity<AuthResponse> refresh(HttpServletRequest request, HttpServletResponse response) {
        RefreshService.Outcome outcome = refresh.refresh(cookies.readRefresh(request), cookies.readCsrf(request), ctx(request));
        if (outcome instanceof RefreshService.Refreshed r) {
            return withSession(r.issued(), r.user(), response);
        }
        cookies.clear(response);
        throw RefreshService.invalidRefresh();
    }

    @PostMapping("/logout")
    public ResponseEntity<Void> logout(HttpServletRequest request, HttpServletResponse response) {
        refresh.logout(cookies.readRefresh(request), ctx(request));
        cookies.clear(response);
        return ResponseEntity.noContent().build();
    }

    @PostMapping("/forgot-password")
    public ResponseEntity<AcceptedResponse> forgot(@Valid @RequestBody EmailRequest body, HttpServletRequest request) {
        passwordReset.requestReset(body.email(), ctx(request));
        return ResponseEntity.accepted().body(new AcceptedResponse(FORGOT_ACCEPTED));
    }

    @PostMapping("/reset-password")
    @org.springframework.web.bind.annotation.ResponseStatus(HttpStatus.NO_CONTENT)
    public void reset(@Valid @RequestBody ResetPasswordRequest body, HttpServletRequest request,
            HttpServletResponse response) {
        passwordReset.reset(body.token(), body.newPassword(), ctx(request));
        cookies.clear(response); // any session in this browser was revoked too
    }

    private ResponseEntity<AuthResponse> withSession(SessionIssuer.Issued issued, User user,
            HttpServletResponse response) {
        cookies.issue(response, issued.refreshToken(), issued.rememberMe());
        return ResponseEntity.ok()
                .cacheControl(CacheControl.noStore())
                .body(new AuthResponse(issued.access().token(), issued.access().expiresAt(), summaries.of(user)));
    }
}
