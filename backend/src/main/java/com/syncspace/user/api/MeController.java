package com.syncspace.user.api;

import com.syncspace.auth.api.AuthDtos.AcceptedResponse;
import com.syncspace.auth.service.RequestContext;
import com.syncspace.common.security.ClientInfo;
import com.syncspace.common.security.CurrentUser;
import com.syncspace.user.api.MeDtos.ChangeEmailRequest;
import com.syncspace.user.api.MeDtos.ChangePasswordRequest;
import com.syncspace.user.api.MeDtos.ChangePasswordResponse;
import com.syncspace.user.api.MeDtos.MeResponse;
import com.syncspace.user.api.MeDtos.RevokedResponse;
import com.syncspace.user.api.MeDtos.SessionView;
import com.syncspace.user.api.MeDtos.UpdateMeRequest;
import com.syncspace.user.service.AccountService;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.validation.Valid;
import java.util.List;
import java.util.UUID;
import org.springframework.http.CacheControl;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/v1/me")
public class MeController {

    static final String EMAIL_CHANGE_ACCEPTED =
            "If this address can be used, we've sent a confirmation link to it. Your email changes once you click it.";

    private final AccountService account;
    private final ClientInfo clientInfo;

    public MeController(AccountService account, ClientInfo clientInfo) {
        this.account = account;
        this.clientInfo = clientInfo;
    }

    private RequestContext ctx(HttpServletRequest request) {
        return new RequestContext(clientInfo.ipHash(request), clientInfo.userAgent(request));
    }

    @GetMapping
    public MeResponse me() {
        return account.me(CurrentUser.require());
    }

    @PatchMapping
    public MeResponse update(@Valid @RequestBody UpdateMeRequest body) {
        return account.update(CurrentUser.require(), body);
    }

    @PostMapping("/password")
    public ResponseEntity<ChangePasswordResponse> changePassword(@Valid @RequestBody ChangePasswordRequest body,
            HttpServletRequest request) {
        return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(account.changePassword(
                CurrentUser.require(), body.currentPassword(), body.newPassword(), ctx(request)));
    }

    @PostMapping("/email")
    public ResponseEntity<AcceptedResponse> changeEmail(@Valid @RequestBody ChangeEmailRequest body,
            HttpServletRequest request) {
        account.requestEmailChange(CurrentUser.require(), body.newEmail(), body.password(), ctx(request));
        return ResponseEntity.accepted().body(new AcceptedResponse(EMAIL_CHANGE_ACCEPTED));
    }

    @GetMapping("/sessions")
    public List<SessionView> sessions() {
        return account.sessions(CurrentUser.require());
    }

    @DeleteMapping("/sessions/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    public void revoke(@PathVariable UUID id, HttpServletRequest request) {
        account.revokeSession(CurrentUser.require(), id, ctx(request));
    }

    @DeleteMapping("/sessions")
    public ResponseEntity<RevokedResponse> revokeOthers(@RequestParam(name = "others") boolean others,
            HttpServletRequest request) {
        if (!others) {
            throw new com.syncspace.common.error.ApiException(HttpStatus.BAD_REQUEST, "VALIDATION_FAILED",
                    "Only others=true is supported.");
        }
        return ResponseEntity.ok(new RevokedResponse(account.revokeOtherSessions(CurrentUser.require(), ctx(request))));
    }
}
