import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { expect, it } from 'vitest'
import { getRoutesFilePath } from '../config/paths'
import { ensureRoutesFile, loadRoutes, setByokMode } from '../config/routesStore'
import { NATIVE_LOCAL_LOOP_REDIRECT } from '../data/defaults'

const obsolete = 'aiserver.v1.DashboardService/GetEffectiveUserPlugins'

it('removes the legacy plugin redirect on upgrade and preserves custom routes', async () => {
  const path = getRoutesFilePath()
  const customRoute = 'aiserver.v1.Example/CustomMethod'
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ byokMode: 1, server: { port: 39832 }, redirect: [customRoute, obsolete] }))

  const upgraded = [customRoute, ...NATIVE_LOCAL_LOOP_REDIRECT]
  expect(loadRoutes().redirect).toEqual(upgraded)
  expect(await ensureRoutesFile()).toMatchObject({ byokMode: 1, server: { port: 39832 }, redirect: upgraded })
  expect(JSON.parse(readFileSync(path, 'utf8')).redirect).toEqual(upgraded)
  expect((await setByokMode(1)).redirect).not.toContain(obsolete)
})

it.each([0, 1] as const)('migrates native loop redirects once in BYOK mode %s', async (byokMode) => {
  const path = getRoutesFilePath()
  const custom = 'aiserver.v1.Example/CustomMethod'
  const existing = byokMode ? [custom, NATIVE_LOCAL_LOOP_REDIRECT[0]] : [custom]
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ byokMode, redirect: existing }))

  const expected = byokMode ? [custom, ...NATIVE_LOCAL_LOOP_REDIRECT] : existing
  expect((await ensureRoutesFile()).redirect).toEqual(expected)
  expect((await ensureRoutesFile()).redirect).toEqual(expected)
  expect(loadRoutes().redirect).toEqual(expected)
})
