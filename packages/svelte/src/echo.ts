import type { LiveOptions } from 'inertiax-core'
import { echoLive, type EchoOptions } from 'inertiax-core/echo'
import { echo as resolveEcho, echoIsConfigured } from '@laravel/echo-svelte'

export type { EchoOptions }

/** Delivers live prop updates over the Echo instance `configureEcho()` from `@laravel/echo-svelte` set up. */
export const echo = (options: EchoOptions = {}): LiveOptions =>
  echoLive({ echo: resolveEcho, echoIsConfigured }, options)
