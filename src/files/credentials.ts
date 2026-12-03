// Launch and run credentials belong to the transport and its private files, not to the
// project's checked values: no domain record carries one.
import { Schema } from 'effect'

export const LaunchNonce = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)).pipe(Schema.brand('LaunchNonce'))
export const LaunchVerifier = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)).pipe(Schema.brand('LaunchVerifier'))
export const HostCredential = Schema.String.check(Schema.isPattern(/^host\.[a-f0-9]{64}$/u))
  .pipe(Schema.brand('HostCredential'))
const RunCredential = Schema.String.check(Schema.isPattern(/^run\.[a-f0-9]{32}\.[a-f0-9]{64}$/u))
  .pipe(Schema.brand('RunCredential'))
export const ProjectCredential = Schema.Union([HostCredential, RunCredential])
