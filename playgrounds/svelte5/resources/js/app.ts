import { createInertiaApp } from 'inertiax-svelte'
import { echo } from 'inertiax-svelte/echo'
import { configureEcho } from '@laravel/echo-svelte'
import Layout from './Components/Layout.svelte'

configureEcho({ broadcaster: 'reverb' })

createInertiaApp({
  layout: () => Layout,
  live: echo(),
})
