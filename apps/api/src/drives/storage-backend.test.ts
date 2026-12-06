import { afterEach, describe, expect, test } from 'bun:test';
import { config } from '../config';
import { driveVolume } from './service';
import {
  driveStorageAvailable,
  getDriveStorageBackend,
  resolveDriveStorageBackendKind,
} from './storage-backend';

const mutableConfig = config as unknown as {
  KORTIX_DRIVE_STORAGE_BACKEND: 'auto' | 'platinum' | 'object';
  KORTIX_DRIVE_S3_BUCKET: string;
  PLATINUM_API_KEY: string;
  ALLOWED_SANDBOX_PROVIDERS: string[];
};

const saved = {
  backend: mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND,
  bucket: mutableConfig.KORTIX_DRIVE_S3_BUCKET,
  platinumKey: mutableConfig.PLATINUM_API_KEY,
  providers: [...mutableConfig.ALLOWED_SANDBOX_PROVIDERS],
};

afterEach(() => {
  mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = saved.backend;
  mutableConfig.KORTIX_DRIVE_S3_BUCKET = saved.bucket;
  mutableConfig.PLATINUM_API_KEY = saved.platinumKey;
  mutableConfig.ALLOWED_SANDBOX_PROVIDERS = [...saved.providers];
});

describe('resolveDriveStorageBackendKind & getDriveStorageBackend', () => {
  test('auto: selects platinum when only Platinum is configured', () => {
    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'auto';
    mutableConfig.PLATINUM_API_KEY = 'pt_test_key';
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = '';
    expect(resolveDriveStorageBackendKind()).toBe('platinum');
    expect(driveStorageAvailable()).toBe(true);
    expect(getDriveStorageBackend().kind).toBe('platinum');
  });

  test('auto: selects object when only S3 bucket is configured', () => {
    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'auto';
    mutableConfig.PLATINUM_API_KEY = '';
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = 'cn-drives-bucket';
    expect(resolveDriveStorageBackendKind()).toBe('object');
    expect(driveStorageAvailable()).toBe(true);
    expect(getDriveStorageBackend().kind).toBe('object');
  });

  test('auto: tie-breaks by getDefaultProvider() when both Platinum and S3 bucket are configured', () => {
    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'auto';
    mutableConfig.PLATINUM_API_KEY = 'pt_test_key';
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = 'cn-drives-bucket';

    mutableConfig.ALLOWED_SANDBOX_PROVIDERS = ['platinum', 'cn-e2b'];
    expect(resolveDriveStorageBackendKind()).toBe('platinum');

    mutableConfig.ALLOWED_SANDBOX_PROVIDERS = ['cn-e2b', 'platinum'];
    expect(resolveDriveStorageBackendKind()).toBe('object');
  });

  test('explicit platinum or object overrides auto-selection', () => {
    mutableConfig.PLATINUM_API_KEY = 'pt_test_key';
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = 'cn-drives-bucket';
    mutableConfig.ALLOWED_SANDBOX_PROVIDERS = ['platinum', 'cn-e2b'];

    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'object';
    expect(resolveDriveStorageBackendKind()).toBe('object');
    expect(getDriveStorageBackend().kind).toBe('object');

    mutableConfig.ALLOWED_SANDBOX_PROVIDERS = ['cn-e2b', 'platinum'];
    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'platinum';
    expect(resolveDriveStorageBackendKind()).toBe('platinum');
    expect(getDriveStorageBackend().kind).toBe('platinum');
  });

  test('returns null and driveStorageAvailable() === false when selected backend lacks credentials/bucket', () => {
    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'object';
    mutableConfig.PLATINUM_API_KEY = 'pt_test_key';
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = '';
    expect(resolveDriveStorageBackendKind()).toBeNull();
    expect(driveStorageAvailable()).toBe(false);

    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'auto';
    mutableConfig.PLATINUM_API_KEY = '';
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = '';
    expect(resolveDriveStorageBackendKind()).toBeNull();
    expect(driveStorageAvailable()).toBe(false);
  });

  test('explicit volume.backend routes existing rows to their authoritative backend', () => {
    mutableConfig.KORTIX_DRIVE_STORAGE_BACKEND = 'object';
    mutableConfig.PLATINUM_API_KEY = 'pt_test_key';
    mutableConfig.KORTIX_DRIVE_S3_BUCKET = 'cn-drives-bucket';

    const legacyPlatinum = driveVolume({
      platinumVolumeName: 'kd-legacy',
      platinumVolumeRegion: 'us-east',
      platinumVolumeMove: null,
      storageBackend: null,
    });
    expect(legacyPlatinum.backend).toBeUndefined();
    expect(getDriveStorageBackend(legacyPlatinum.backend).kind).toBe('object');

    const explicitPlatinum = driveVolume({
      platinumVolumeName: 'kd-pt',
      platinumVolumeRegion: null,
      platinumVolumeMove: null,
      storageBackend: 'platinum',
    });
    expect(explicitPlatinum.backend).toBe('platinum');
    expect(getDriveStorageBackend(explicitPlatinum.backend).kind).toBe('platinum');

    const explicitObject = driveVolume({
      platinumVolumeName: 'kd-obj',
      platinumVolumeRegion: null,
      platinumVolumeMove: null,
      storageBackend: 'object',
    });
    expect(explicitObject.backend).toBe('object');
    expect(getDriveStorageBackend(explicitObject.backend).kind).toBe('object');
  });
});
