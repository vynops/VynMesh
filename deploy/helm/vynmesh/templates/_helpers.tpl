{{/* Chart name. */}}
{{- define "vynmesh.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Fully qualified app name. */}}
{{- define "vynmesh.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "vynmesh.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "vynmesh.labels" -}}
helm.sh/chart: {{ include "vynmesh.chart" . }}
{{ include "vynmesh.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "vynmesh.selectorLabels" -}}
app.kubernetes.io/name: {{ include "vynmesh.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/* Name of the Secret holding sensitive env vars. */}}
{{- define "vynmesh.secretName" -}}
{{- if .Values.secrets.create }}
{{- include "vynmesh.fullname" . }}
{{- else }}
{{- required "secrets.existingSecret is required when secrets.create=false" .Values.secrets.existingSecret }}
{{- end }}
{{- end }}

{{/* Name of the PVC mounted at /app/data. */}}
{{- define "vynmesh.claimName" -}}
{{- default (printf "%s-data" (include "vynmesh.fullname" .)) .Values.persistence.existingClaim }}
{{- end }}
