export const changeProfiles = {
  "generic": {
    "schema_version": "osuite.change_profile.v1",
    "system": "generic",
    "fields": {
      "id": {
        "first": [
          [
            "id"
          ]
        ]
      },
      "time": {
        "first": [
          [
            "time"
          ]
        ]
      },
      "operation": {
        "first": [
          [
            "operation"
          ]
        ]
      },
      "target": {
        "first": [
          [
            "target"
          ]
        ]
      },
      "actor": {
        "first": [
          [
            "actor"
          ]
        ]
      },
      "action_id": {
        "exact": [
          [
            "action_id"
          ]
        ]
      }
    },
    "read_only": [
      {
        "path": [
          "read_only"
        ],
        "in": [
          true,
          "true"
        ]
      }
    ],
    "failed": [
      {
        "path": [
          "failed"
        ],
        "in": [
          true,
          "true"
        ]
      }
    ],
    "grants_access": [
      {
        "path": [
          "grants_access"
        ],
        "in": [
          true,
          "true"
        ]
      }
    ]
  },
  "aws-cloudtrail": {
    "schema_version": "osuite.change_profile.v1",
    "system": "aws-cloudtrail",
    "docs": "https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-event-reference-record-contents.html",
    "records": [
      [
        "Records"
      ],
      [
        "Events"
      ]
    ],
    "expand": [
      {
        "path": [
          "CloudTrailEvent"
        ],
        "as": "json",
        "replace": true
      }
    ],
    "fields": {
      "id": {
        "first": [
          [
            "eventID"
          ]
        ]
      },
      "time": {
        "first": [
          [
            "eventTime"
          ]
        ]
      },
      "operation": {
        "join": [
          [
            "eventSource"
          ],
          [
            "eventName"
          ]
        ],
        "with": ":"
      },
      "target": {
        "first": [
          [
            "resources",
            "*",
            "ARN"
          ],
          [
            "requestParameters",
            "userName"
          ],
          [
            "requestParameters",
            "roleName"
          ],
          [
            "requestParameters",
            "groupId"
          ],
          [
            "requestParameters",
            "bucketName"
          ],
          [
            "requestParameters",
            "functionName"
          ],
          [
            "requestParameters",
            "dBInstanceIdentifier"
          ],
          [
            "requestParameters",
            "name"
          ],
          [
            "requestParameters",
            "instancesSet",
            "items",
            "*",
            "instanceId"
          ],
          [
            "responseElements",
            "instancesSet",
            "items",
            "*",
            "instanceId"
          ]
        ]
      },
      "actor": {
        "first": [
          [
            "userIdentity",
            "arn"
          ],
          [
            "userIdentity",
            "invokedBy"
          ],
          [
            "userIdentity",
            "principalId"
          ]
        ]
      },
      "action_id": {
        "marked": [
          [
            "userIdentity",
            "sessionContext",
            "sourceIdentity"
          ],
          [
            "userIdentity",
            "arn"
          ],
          [
            "requestParameters",
            "roleSessionName"
          ]
        ]
      }
    },
    "read_only": [
      {
        "path": [
          "readOnly"
        ],
        "in": [
          true,
          "true"
        ]
      }
    ],
    "failed": [
      {
        "path": [
          "errorCode"
        ],
        "exists": true
      }
    ],
    "grants_access": [
      [
        {
          "path": [
            "eventSource"
          ],
          "in": [
            "iam.amazonaws.com"
          ]
        },
        {
          "path": [
            "eventName"
          ],
          "in": [
            "CreateAccessKey",
            "CreateUser",
            "CreateRole",
            "CreateLoginProfile",
            "UpdateLoginProfile",
            "UpdateAccessKey",
            "CreateServiceSpecificCredential",
            "ResetServiceSpecificCredential",
            "UpdateServiceSpecificCredential",
            "UploadSigningCertificate",
            "UploadSSHPublicKey",
            "AttachUserPolicy",
            "AttachRolePolicy",
            "AttachGroupPolicy",
            "PutUserPolicy",
            "PutRolePolicy",
            "PutGroupPolicy",
            "CreatePolicyVersion",
            "SetDefaultPolicyVersion",
            "UpdateAssumeRolePolicy",
            "AddUserToGroup",
            "AddRoleToInstanceProfile",
            "CreateOpenIDConnectProvider",
            "AddClientIDToOpenIDConnectProvider",
            "UpdateOpenIDConnectProviderThumbprint",
            "CreateSAMLProvider",
            "UpdateSAMLProvider",
            "DeleteRolePermissionsBoundary",
            "DeleteUserPermissionsBoundary"
          ]
        }
      ]
    ]
  },
  "azure-activity": {
    "schema_version": "osuite.change_profile.v1",
    "system": "azure-activity",
    "docs": "https://learn.microsoft.com/en-us/azure/azure-monitor/platform/activity-log-schema",
    "records": [
      [
        "value"
      ]
    ],
    "only": [
      {
        "path": [
          "category",
          "value"
        ],
        "in": [
          "Administrative"
        ]
      }
    ],
    "fields": {
      "id": [
        {
          "join": [
            [
              "operationId"
            ],
            [
              "operationName",
              "value"
            ],
            [
              "resourceId"
            ]
          ],
          "with": "|"
        },
        {
          "first": [
            [
              "eventDataId"
            ]
          ]
        }
      ],
      "time": {
        "first": [
          [
            "eventTimestamp"
          ]
        ]
      },
      "operation": {
        "first": [
          [
            "operationName",
            "value"
          ]
        ]
      },
      "target": {
        "first": [
          [
            "resourceId"
          ]
        ]
      },
      "actor": {
        "first": [
          [
            "caller"
          ]
        ]
      }
    },
    "failed": [
      {
        "path": [
          "status",
          "value"
        ],
        "in": [
          "Failed"
        ]
      }
    ],
    "grants_access": [
      {
        "path": [
          "operationName",
          "value"
        ],
        "starts_with": [
          "Microsoft.Authorization/roleAssignments/write",
          "Microsoft.Authorization/roleDefinitions/write",
          "Microsoft.Authorization/elevateAccess/",
          "Microsoft.ManagedIdentity/userAssignedIdentities/write",
          "Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials/write",
          "Microsoft.KeyVault/vaults/accessPolicies/write"
        ]
      },
      {
        "path": [
          "operationName",
          "value"
        ],
        "ends_with": [
          "/listKeys/action",
          "/regenerateKey/action",
          "/listCredentials/action",
          "/listSecrets/action"
        ]
      }
    ],
    "same_id": "merge",
    "begins": [
      {
        "path": [
          "status",
          "value"
        ],
        "in": [
          "Started"
        ]
      }
    ],
    "read_only": [
      {
        "path": [
          "operationName",
          "value"
        ],
        "ends_with": [
          "/read"
        ]
      }
    ]
  },
  "entra-audit": {
    "schema_version": "osuite.change_profile.v1",
    "system": "entra-audit",
    "docs": "https://learn.microsoft.com/en-us/graph/api/resources/directoryaudit",
    "records": [
      [
        "value"
      ]
    ],
    "fields": {
      "id": {
        "first": [
          [
            "id"
          ]
        ]
      },
      "time": {
        "first": [
          [
            "activityDateTime"
          ]
        ]
      },
      "operation": {
        "first": [
          [
            "activityDisplayName"
          ]
        ]
      },
      "target": {
        "first": [
          [
            "targetResources",
            0,
            "id"
          ],
          [
            "targetResources",
            0,
            "displayName"
          ]
        ]
      },
      "actor": {
        "first": [
          [
            "initiatedBy",
            "app",
            "servicePrincipalId"
          ],
          [
            "initiatedBy",
            "app",
            "appId"
          ],
          [
            "initiatedBy",
            "app",
            "displayName"
          ],
          [
            "initiatedBy",
            "user",
            "userPrincipalName"
          ],
          [
            "initiatedBy",
            "user",
            "id"
          ]
        ]
      },
      "action_id": {
        "marked": [
          [
            "additionalDetails",
            "*",
            "value"
          ]
        ]
      }
    },
    "failed": [
      {
        "path": [
          "result"
        ],
        "in": [
          "failure",
          "timeout"
        ]
      }
    ],
    "grants_access": [
      {
        "path": [
          "activityDisplayName"
        ],
        "in": [
          "Add service principal",
          "Add service principal credentials",
          "Add application",
          "Update application - Certificates and secrets management",
          "Update application – Certificates and secrets management",
          "Add application SSL certificate",
          "Add app role assignment to service principal",
          "Add app role assignment to group",
          "Add delegated permission grant",
          "Consent to application",
          "Grant contextual consent to application",
          "Add owner to application",
          "Add owner to service principal",
          "Add owner to group",
          "Add member to group",
          "Generate key"
        ]
      },
      {
        "path": [
          "activityDisplayName"
        ],
        "starts_with": [
          "Add member to role",
          "Add eligible member to role"
        ]
      }
    ]
  },
  "google-cloud-audit": {
    "schema_version": "osuite.change_profile.v1",
    "system": "google-cloud-audit",
    "docs": "https://cloud.google.com/logging/docs/reference/audit/auditlog/rest/Shared.Types/AuditLog",
    "records": [
      [
        "entries"
      ]
    ],
    "only": [
      {
        "path": [
          "protoPayload",
          "methodName"
        ],
        "exists": true
      }
    ],
    "fields": {
      "id": [
        {
          "join": [
            [
              "operation",
              "producer"
            ],
            [
              "operation",
              "id"
            ]
          ],
          "with": "|",
          "all": true
        },
        {
          "join": [
            [
              "insertId"
            ],
            [
              "timestamp"
            ]
          ],
          "with": "@"
        }
      ],
      "time": {
        "first": [
          [
            "timestamp"
          ]
        ]
      },
      "operation": {
        "first": [
          [
            "protoPayload",
            "methodName"
          ]
        ]
      },
      "target": {
        "first": [
          [
            "protoPayload",
            "resourceName"
          ]
        ]
      },
      "actor": {
        "first": [
          [
            "protoPayload",
            "authenticationInfo",
            "principalEmail"
          ],
          [
            "protoPayload",
            "authenticationInfo",
            "principalSubject"
          ]
        ]
      },
      "action_id": {
        "marked": [
          [
            "protoPayload",
            "requestMetadata",
            "requestAttributes",
            "reason"
          ],
          [
            "protoPayload",
            "requestMetadata",
            "callerSuppliedUserAgent"
          ]
        ]
      }
    },
    "read_only": [
      [
        {
          "path": [
            "protoPayload",
            "authorizationInfo",
            "*",
            "permissionType"
          ],
          "in": [
            "ADMIN_READ",
            "DATA_READ"
          ]
        },
        {
          "path": [
            "protoPayload",
            "authorizationInfo",
            "*",
            "permissionType"
          ],
          "not_in": [
            "ADMIN_WRITE",
            "DATA_WRITE"
          ]
        }
      ]
    ],
    "failed": [
      {
        "path": [
          "protoPayload",
          "status",
          "code"
        ],
        "at_least": 1
      }
    ],
    "grants_access": [
      {
        "path": [
          "protoPayload",
          "methodName"
        ],
        "in": [
          "google.iam.admin.v1.CreateServiceAccount",
          "google.iam.admin.v1.CreateServiceAccountKey",
          "google.iam.admin.v1.UploadServiceAccountKey",
          "google.iam.admin.v1.EnableServiceAccount",
          "google.iam.admin.v1.EnableServiceAccountKey",
          "google.iam.admin.v1.CreateRole",
          "google.iam.admin.v1.UpdateRole",
          "GenerateAccessToken"
        ]
      },
      {
        "path": [
          "protoPayload",
          "methodName"
        ],
        "ends_with": [
          "SetIamPolicy",
          ".SetIAMPolicy"
        ]
      }
    ],
    "same_id": "merge",
    "begins": [
      [
        {
          "path": [
            "operation",
            "first"
          ],
          "in": [
            true
          ]
        },
        {
          "path": [
            "operation",
            "last"
          ],
          "not_in": [
            true
          ]
        }
      ]
    ]
  },
  "microsoft-365": {
    "schema_version": "osuite.change_profile.v1",
    "system": "microsoft-365",
    "docs": "https://learn.microsoft.com/en-us/office/office-365-management-api/office-365-management-activity-api-schema",
    "expand": [
      {
        "path": [
          "AuditData"
        ],
        "as": "json",
        "replace": true
      }
    ],
    "timezone": "UTC",
    "fields": {
      "id": {
        "first": [
          [
            "Id"
          ]
        ]
      },
      "time": {
        "first": [
          [
            "CreationTime"
          ]
        ]
      },
      "operation": {
        "join": [
          [
            "Workload"
          ],
          [
            "Operation"
          ]
        ],
        "with": ":"
      },
      "target": {
        "first": [
          [
            "ObjectId"
          ],
          [
            "Target",
            0,
            "ID"
          ]
        ]
      },
      "actor": {
        "first": [
          [
            "UserId"
          ],
          [
            "UserKey"
          ]
        ]
      },
      "action_id": {
        "marked": [
          [
            "UserAgent"
          ]
        ]
      }
    },
    "read_only": [
      {
        "path": [
          "Operation"
        ],
        "in": [
          "FileAccessed",
          "FileAccessedExtended",
          "FilePreviewed",
          "FileDownloaded",
          "MailItemsAccessed",
          "PageViewed",
          "PageViewedExtended",
          "SearchQueryPerformed",
          "UserLoggedIn"
        ]
      }
    ],
    "failed": [
      {
        "path": [
          "ResultStatus"
        ],
        "in": [
          "Failed",
          "False",
          "Failure"
        ]
      }
    ],
    "grants_access": [
      {
        "path": [
          "Operation"
        ],
        "in": [
          "Add service principal.",
          "Add service principal credentials.",
          "Add delegation entry.",
          "Set delegation entry.",
          "Add app role assignment to service principal.",
          "Add delegated permission grant.",
          "Consent to application.",
          "Add application.",
          "Update application – Certificates and secrets management ",
          "Update application – Certificates and secrets management",
          "Add owner to application.",
          "Add owner to service principal.",
          "Add member to group.",
          "Add-MailboxPermission",
          "Add-RecipientPermission",
          "New-ManagementRoleAssignment",
          "Set-ManagementRoleAssignment",
          "Add-RoleGroupMember"
        ]
      },
      {
        "path": [
          "Operation"
        ],
        "starts_with": [
          "Add member to role",
          "Add eligible member to role",
          "Add partner"
        ]
      }
    ]
  },
  "kubernetes-audit": {
    "schema_version": "osuite.change_profile.v1",
    "system": "kubernetes-audit",
    "docs": "https://kubernetes.io/docs/reference/config-api/apiserver-audit.v1/",
    "records": [
      [
        "items"
      ]
    ],
    "only": [
      {
        "path": [
          "stage"
        ],
        "in": [
          "ResponseStarted",
          "ResponseComplete",
          "Panic"
        ]
      }
    ],
    "fields": {
      "id": [
        {
          "join": [
            [
              "auditID"
            ],
            [
              "requestReceivedTimestamp"
            ]
          ],
          "with": "@",
          "all": true
        },
        {
          "first": [
            [
              "auditID"
            ]
          ]
        }
      ],
      "time": {
        "first": [
          [
            "requestReceivedTimestamp"
          ],
          [
            "stageTimestamp"
          ]
        ]
      },
      "operation": {
        "join": [
          [
            "verb"
          ],
          [
            "objectRef",
            "resource"
          ],
          [
            "objectRef",
            "subresource"
          ]
        ],
        "with": "/"
      },
      "target": [
        {
          "when": {
            "path": [
              "objectRef",
              "resource"
            ],
            "in": [
              "namespaces"
            ]
          },
          "join": [
            [
              "objectRef",
              "resource"
            ],
            [
              "objectRef",
              "name"
            ]
          ],
          "with": "/",
          "all": true
        },
        {
          "join": [
            [
              "objectRef",
              "namespace"
            ],
            [
              "objectRef",
              "resource"
            ],
            [
              "objectRef",
              "name"
            ]
          ],
          "with": "/",
          "all": true
        },
        {
          "join": [
            [
              "objectRef",
              "namespace"
            ],
            [
              "objectRef",
              "resource"
            ]
          ],
          "with": "/",
          "all": true
        },
        {
          "join": [
            [
              "objectRef",
              "resource"
            ],
            [
              "objectRef",
              "name"
            ]
          ],
          "with": "/"
        }
      ],
      "actor": {
        "first": [
          [
            "impersonatedUser",
            "username"
          ],
          [
            "user",
            "username"
          ]
        ]
      },
      "action_id": {
        "exact": [
          [
            "annotations",
            "osuite.ai/action-id"
          ],
          [
            "annotations",
            "gate.osuite.ai/action-id"
          ]
        ],
        "marked": [
          [
            "userAgent"
          ]
        ]
      }
    },
    "read_only": [
      [
        {
          "path": [
            "verb"
          ],
          "in": [
            "get",
            "list",
            "watch",
            "head",
            "options"
          ]
        },
        {
          "path": [
            "objectRef",
            "subresource"
          ],
          "not_in": [
            "exec",
            "attach",
            "portforward",
            "proxy"
          ]
        }
      ]
    ],
    "failed": [
      {
        "path": [
          "responseStatus",
          "code"
        ],
        "at_least": 400
      }
    ],
    "grants_access": [
      [
        {
          "path": [
            "objectRef",
            "resource"
          ],
          "in": [
            "roles",
            "rolebindings",
            "clusterroles",
            "clusterrolebindings",
            "serviceaccounts",
            "certificatesigningrequests",
            "secrets"
          ]
        },
        {
          "path": [
            "verb"
          ],
          "in": [
            "create",
            "update",
            "patch"
          ]
        }
      ]
    ],
    "same_id": "merge",
    "begins": [
      {
        "path": [
          "stage"
        ],
        "in": [
          "ResponseStarted"
        ]
      }
    ]
  },
  "github-audit": {
    "schema_version": "osuite.change_profile.v1",
    "system": "github-audit",
    "docs": "https://docs.github.com/en/organizations/keeping-your-organization-secure/managing-security-settings-for-your-organization/audit-log-events-for-your-organization",
    "fields": {
      "id": {
        "first": [
          [
            "_document_id"
          ]
        ]
      },
      "time": {
        "first": [
          [
            "@timestamp"
          ],
          [
            "created_at"
          ]
        ]
      },
      "operation": {
        "first": [
          [
            "action"
          ]
        ]
      },
      "target": {
        "first": [
          [
            "repo"
          ],
          [
            "user"
          ],
          [
            "team"
          ],
          [
            "name"
          ],
          [
            "org"
          ]
        ]
      },
      "actor": {
        "first": [
          [
            "actor"
          ],
          [
            "actor_id"
          ]
        ]
      },
      "action_id": {
        "marked": [
          [
            "user_agent"
          ]
        ]
      }
    },
    "read_only": [
      {
        "path": [
          "action"
        ],
        "in": [
          "git.clone",
          "git.fetch"
        ]
      }
    ],
    "grants_access": [
      {
        "path": [
          "action"
        ],
        "in": [
          "org.add_member",
          "org.update_member",
          "repo.add_member",
          "repo.update_member",
          "team.add_member",
          "team.add_repository",
          "team.update_repository_permission",
          "personal_access_token.access_granted",
          "public_key.create",
          "protected_branch.destroy",
          "protected_branch.policy_override",
          "environment.remove_protection_rule",
          "repository_ruleset.destroy",
          "repository_ruleset.update"
        ]
      },
      {
        "path": [
          "action"
        ],
        "starts_with": [
          "integration_installation.create",
          "integration_installation.repositories_added",
          "integration_installation.unsuspend"
        ]
      }
    ],
    "skip": [
      {
        "path": [
          "action"
        ],
        "in": [
          "workflows.prepared_workflow_job",
          "workflows.completed_workflow_run"
        ]
      },
      {
        "path": [
          "action"
        ],
        "starts_with": [
          "code_scanning.alert_appeared",
          "code_scanning.alert_created",
          "code_scanning.alert_closed_became"
        ]
      }
    ]
  },
  "postgres-pgaudit": {
    "schema_version": "osuite.change_profile.v1",
    "system": "postgres-pgaudit",
    "docs": "https://github.com/pgaudit/pgaudit#format",
    "expand": [
      {
        "path": [
          "message"
        ],
        "as": "csv",
        "after": "AUDIT: ",
        "columns": [
          "type",
          "statement_id",
          "substatement_id",
          "class",
          "command",
          "object_type",
          "object_name",
          "statement",
          "parameter"
        ],
        "name": "audit"
      }
    ],
    "only": [
      {
        "path": [
          "audit",
          "type"
        ],
        "in": [
          "SESSION",
          "OBJECT"
        ]
      }
    ],
    "fields": {
      "id": {
        "join": [
          [
            "session_id"
          ],
          [
            "line_num"
          ]
        ],
        "with": ":"
      },
      "time": {
        "first": [
          [
            "timestamp"
          ]
        ]
      },
      "operation": {
        "join": [
          [
            "audit",
            "class"
          ],
          [
            "audit",
            "command"
          ]
        ],
        "with": ":"
      },
      "target": {
        "join": [
          [
            "dbname"
          ],
          [
            "audit",
            "object_name"
          ]
        ],
        "with": ".",
        "all": true
      },
      "actor": {
        "first": [
          [
            "user"
          ]
        ]
      },
      "action_id": {
        "marked": [
          [
            "audit",
            "statement"
          ],
          [
            "application_name"
          ]
        ]
      }
    },
    "read_only": [
      {
        "path": [
          "audit",
          "class"
        ],
        "in": [
          "READ"
        ]
      }
    ],
    "grants_access": [
      {
        "path": [
          "audit",
          "class"
        ],
        "in": [
          "ROLE"
        ]
      }
    ]
  }
}
