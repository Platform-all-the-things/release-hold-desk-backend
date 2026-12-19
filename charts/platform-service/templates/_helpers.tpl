{{/*
platform-service library.

Contract every consuming chart follows (see README):
  .Values.global.cloud.provider   local | gke | aks | eks   (set by adapters/<provider>/values.yaml)
  .Values.global.environment      local | staging | production
  .Values.global.org.{profile,owner,repo}
  .Values.image.{repository,tag,digest}   digest is required
*/}}

{{- define "platform-service.providers" -}}local gke aks eks{{- end -}}
{{- define "platform-service.environments" -}}local staging production{{- end -}}
{{- define "platform-service.profiles" -}}release foundation tooling governance sandbox{{- end -}}

{{- define "platform-service.validate" -}}
{{- $g := .Values.global | default dict -}}
{{- $cloud := $g.cloud | default dict -}}
{{- $org := $g.org | default dict -}}
{{- $provider := required "global.cloud.provider is required (install with -f adapters/<provider>/values.yaml)" $cloud.provider -}}
{{- if not (has $provider (splitList " " (include "platform-service.providers" .))) -}}
{{- fail (printf "global.cloud.provider %q is not one of: %s" $provider (include "platform-service.providers" .)) -}}
{{- end -}}
{{- $env := required "global.environment is required (local, staging or production)" $g.environment -}}
{{- if not (has $env (splitList " " (include "platform-service.environments" .))) -}}
{{- fail (printf "global.environment %q is not one of: %s" $env (include "platform-service.environments" .)) -}}
{{- end -}}
{{- $profile := required "global.org.profile is required" $org.profile -}}
{{- if not (has $profile (splitList " " (include "platform-service.profiles" .))) -}}
{{- fail (printf "global.org.profile %q is not a known profile" $profile) -}}
{{- end -}}
{{- if and (eq $profile "sandbox") (ne $env "local") -}}
{{- fail "sandbox services cannot be deployed to staging or production" -}}
{{- end -}}
{{- $_ := required "global.org.owner is required (owning team)" $org.owner -}}
{{- $_ := required "global.org.repo is required" $org.repo -}}
{{- $_ := required "image.repository is required" .Values.image.repository -}}
{{- $digest := required "image.digest is required: images are pinned by digest" .Values.image.digest -}}
{{- if not (regexMatch "^sha256:[a-f0-9]{64}$" $digest) -}}
{{- fail (printf "image.digest %q is not a sha256 digest" $digest) -}}
{{- end -}}
{{- if eq (toString .Values.image.tag) "latest" -}}
{{- fail "image.tag latest is not allowed" -}}
{{- end -}}
{{- end -}}

{{- define "platform-service.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "platform-service.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := include "platform-service.name" . -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "platform-service.image" -}}
{{- $tag := .Values.image.tag | default .Chart.AppVersion -}}
{{- printf "%s:%s@%s" .Values.image.repository $tag .Values.image.digest -}}
{{- end -}}

{{- define "platform-service.selectorLabels" -}}
app.kubernetes.io/name: {{ include "platform-service.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "platform-service.labels" -}}
{{ include "platform-service.selectorLabels" . }}
app.kubernetes.io/version: {{ .Values.image.tag | default .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: platform-all-the-things
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
org.profile: {{ .Values.global.org.profile }}
org.owner: {{ .Values.global.org.owner }}
org.repo: {{ .Values.global.org.repo }}
environment: {{ .Values.global.environment }}
cloud.provider: {{ .Values.global.cloud.provider }}
{{- end -}}

{{- define "platform-service.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "platform-service.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/* Workload identity: one field per service, mapped to each cloud's annotation. */}}
{{- define "platform-service.identityAnnotations" -}}
{{- $id := .Values.serviceAccount.cloudIdentity | default "" -}}
{{- if $id -}}
{{- $p := .Values.global.cloud.provider -}}
{{- if eq $p "gke" }}
iam.gke.io/gcp-service-account: {{ $id | quote }}
{{- else if eq $p "aks" }}
azure.workload.identity/client-id: {{ $id | quote }}
{{- else if eq $p "eks" }}
eks.amazonaws.com/role-arn: {{ $id | quote }}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "platform-service.identityPodLabels" -}}
{{- if and .Values.serviceAccount.cloudIdentity (eq .Values.global.cloud.provider "aks") }}
azure.workload.identity/use: "true"
{{- end -}}
{{- end -}}

{{/* Load balancer annotations when a service is exposed. Internal by default on every cloud. */}}
{{- define "platform-service.lbAnnotations" -}}
{{- $p := .Values.global.cloud.provider -}}
{{- $internal := .Values.service.internal -}}
{{- if eq $p "gke" -}}
{{- if $internal }}
networking.gke.io/load-balancer-type: "Internal"
{{- end -}}
{{- else if eq $p "aks" -}}
{{- if $internal }}
service.beta.kubernetes.io/azure-load-balancer-internal: "true"
{{- end -}}
{{- else if eq $p "eks" }}
service.beta.kubernetes.io/aws-load-balancer-type: "external"
service.beta.kubernetes.io/aws-load-balancer-nlb-target-type: "ip"
service.beta.kubernetes.io/aws-load-balancer-scheme: {{ ternary "internal" "internet-facing" $internal | quote }}
{{- end -}}
{{- end -}}

{{/* OpenTelemetry resource attributes required by the telemetry standard (plan section 2.2). */}}
{{- define "platform-service.otelEnv" -}}
- name: OTEL_SERVICE_NAME
  value: {{ include "platform-service.name" . | quote }}
- name: OTEL_RESOURCE_ATTRIBUTES
  value: {{ printf "service.version=%s,deployment.environment.name=%s,org.profile=%s,org.owner=%s,org.repo=%s,cloud.provider=%s" (.Values.image.tag | default .Chart.AppVersion | toString) .Values.global.environment .Values.global.org.profile .Values.global.org.owner .Values.global.org.repo .Values.global.cloud.provider | quote }}
{{- with .Values.telemetry.otlpEndpoint }}
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: {{ . | quote }}
{{- end }}
{{- end -}}
