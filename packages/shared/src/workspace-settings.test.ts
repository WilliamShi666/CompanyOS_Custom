import { describe, expect, test } from 'bun:test';

import {
  DEFAULT_ALLOW_MANAGED_PLAZA_CONNECTORS,
  PLAZA_SHARED_SECRET_NAMES,
  WORKSPACE_SETTINGS_LABELS,
  WORKSPACE_SETTINGS_SECTION_ALIASES,
  WORKSPACE_SETTINGS_SECTIONS,
  allowManagedPlazaConnectorsFromMetadata,
  parseWorkspaceSettingsSection,
  plazaSharedSecretName,
  workspaceSettingsAnchor,
  workspaceSettingsPath,
} from './workspace-settings';

describe('workspace settings registry', () => {
  test('every section has one label and appears once', () => {
    expect(new Set(WORKSPACE_SETTINGS_SECTIONS).size).toBe(WORKSPACE_SETTINGS_SECTIONS.length);
    expect(Object.keys(WORKSPACE_SETTINGS_LABELS).sort()).toEqual([...WORKSPACE_SETTINGS_SECTIONS].sort());
  });

  test('every alias names a current section and never shadows one', () => {
    for (const [alias, section] of Object.entries(WORKSPACE_SETTINGS_SECTION_ALIASES)) {
      expect(WORKSPACE_SETTINGS_SECTIONS).toContain(section);
      expect(WORKSPACE_SETTINGS_SECTIONS as readonly string[]).not.toContain(alias);
    }
  });

  test('parse resolves current ids, old ids and nothing else', () => {
    expect(parseWorkspaceSettingsSection('audit-log')).toBe('audit');
    expect(parseWorkspaceSettingsSection('members')).toBe('members');
    expect(parseWorkspaceSettingsSection(' Access ')).toBe('members');
    expect(parseWorkspaceSettingsSection('tokens')).toBe('api-keys');
    expect(parseWorkspaceSettingsSection('loops')).toBe('triggers');
    expect(parseWorkspaceSettingsSection('toString')).toBeNull();
    expect(parseWorkspaceSettingsSection('nope')).toBeNull();
    expect(parseWorkspaceSettingsSection('')).toBeNull();
    expect(parseWorkspaceSettingsSection(undefined)).toBeNull();
  });

  test('Security folded into General: its old links land on General at Sign-in', () => {
    expect(WORKSPACE_SETTINGS_SECTIONS as readonly string[]).not.toContain('security');
    expect(parseWorkspaceSettingsSection('security')).toBe('general');
    expect(parseWorkspaceSettingsSection('settings')).toBe('general');
    expect(parseWorkspaceSettingsSection('legal')).toBe('general');
    expect(workspaceSettingsAnchor('security')).toBe('general-sign-in');
    expect(workspaceSettingsAnchor('legal')).toBe('general-compliance');
    expect(workspaceSettingsAnchor('general')).toBeNull();
    expect(workspaceSettingsAnchor('toString')).toBeNull();
  });

  test('path is /workspaces/<id>/admin[/<section>]', () => {
    const id = '0b6e4c1a-7f2d-4a8e-9c3b-1d2e3f4a5b6c';
    expect(workspaceSettingsPath(id)).toBe(`/workspaces/${id}/admin`);
    expect(workspaceSettingsPath(id, 'api-keys')).toBe(`/workspaces/${id}/admin/api-keys`);
  });

  test('allowManagedPlazaConnectors defaults to true and respects metadata override', () => {
    expect(DEFAULT_ALLOW_MANAGED_PLAZA_CONNECTORS).toBe(true);
    expect(allowManagedPlazaConnectorsFromMetadata(null)).toBe(true);
    expect(allowManagedPlazaConnectorsFromMetadata({})).toBe(true);
    expect(allowManagedPlazaConnectorsFromMetadata({ allowManagedPlazaConnectors: false })).toBe(false);
    expect(allowManagedPlazaConnectorsFromMetadata({ allow_managed_plaza_connectors: false })).toBe(false);
    expect(allowManagedPlazaConnectorsFromMetadata({ allowManagedPlazaConnectors: true })).toBe(true);
  });

  test('plazaSharedSecretName maps standard plaza groups', () => {
    expect(PLAZA_SHARED_SECRET_NAMES['aliyun-bailian']).toBe('PLAZA_ALIYUN_BAILIAN_API_KEY');
    expect(PLAZA_SHARED_SECRET_NAMES.modelscope).toBe('PLAZA_MODELSCOPE_API_KEY');
    expect(PLAZA_SHARED_SECRET_NAMES['tencent-cloud']).toBe('PLAZA_TENCENT_CLOUD_API_KEY');
    expect(plazaSharedSecretName('aliyun-bailian')).toBe('PLAZA_ALIYUN_BAILIAN_API_KEY');
    expect(plazaSharedSecretName('modelscope')).toBe('PLAZA_MODELSCOPE_API_KEY');
    expect(plazaSharedSecretName('tencent-cloud')).toBe('PLAZA_TENCENT_CLOUD_API_KEY');
    expect(plazaSharedSecretName('unknown')).toBeNull();
    expect(plazaSharedSecretName(null)).toBeNull();
  });
});
