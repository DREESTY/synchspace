package com.syncspace.workspace;

import com.syncspace.workspace.service.WorkspaceProperties;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.context.annotation.Configuration;

@Configuration
@EnableConfigurationProperties(WorkspaceProperties.class)
public class WorkspaceConfig {}
