package com.syncspace.auth.service;

import com.syncspace.auth.api.AuthDtos.UserSummary;
import com.syncspace.user.domain.User;
import com.syncspace.user.domain.UserProfile;
import com.syncspace.user.repository.UserProfileRepository;
import org.springframework.stereotype.Component;

@Component
public class UserSummaries {

    private final UserProfileRepository profiles;

    public UserSummaries(UserProfileRepository profiles) {
        this.profiles = profiles;
    }

    public UserSummary of(User u) {
        String name = profiles.findById(u.getId()).map(UserProfile::getFullName).orElse(u.getUsername());
        return new UserSummary(u.getId(), u.getEmail(), u.getUsername(), name, u.getEmailVerifiedAt() != null);
    }

    public String displayName(User u) {
        return profiles.findById(u.getId()).map(UserProfile::getFullName).orElse(u.getUsername());
    }
}
