import { describe, expect, test } from 'bun:test';

import { config } from '../../config';
import {
  FEATURE_FLAGS_ENV_NAME,
  featureFlagsEnvValue,
} from './feature-flag-env';

describe('featureFlagsEnvValue', () => {
  test('lists the enabled flags, sorted, comma-separated', () => {
    const value = featureFlagsEnvValue({ experimental: { voice_call: true } }).split(',');
    expect(value).toContain('voice_call');
    expect([...value].sort()).toEqual(value);
  });
  test('a flag that is off is absent', () => {
    expect(featureFlagsEnvValue({ experimental: { voice_call: false } }).split(',')).not.toContain('voice_call');
  });
  test('genui is always listed, also over a stored flag-era `genui: false`, so an older image keeps the skill', () => {
    expect(featureFlagsEnvValue({ experimental: { genui: false } }).split(',')).toContain('genui');
    expect(featureFlagsEnvValue(null).split(',')).toContain('genui');
  });
  test('artifacts is listed exactly where Drive flags are, over a stored flag-era `artifacts: false`; artifact_comments never', () => {
    const value = featureFlagsEnvValue({ experimental: { artifacts: false, artifact_comments: true } }).split(',');
    expect(value.includes('artifacts')).toBe(value.includes('drives'));
    expect(value).not.toContain('artifact_comments');
  });
  test('goal_mode is listed wherever a Drive can hold a goal, with the goals flag off: a chat binds its own goal', () => {
    const settings = config as {
      PLATINUM_API_KEY?: string;
      KORTIX_DRIVE_STORAGE_BACKEND?: 'auto' | 'platinum' | 'object';
      KORTIX_DRIVE_S3_BUCKET?: string;
    };
    const beforeKey = settings.PLATINUM_API_KEY;
    const beforeBackend = settings.KORTIX_DRIVE_STORAGE_BACKEND;
    const beforeBucket = settings.KORTIX_DRIVE_S3_BUCKET;
    try {
      settings.PLATINUM_API_KEY = '';
      settings.KORTIX_DRIVE_STORAGE_BACKEND = 'auto';
      settings.KORTIX_DRIVE_S3_BUCKET = '';
      expect(featureFlagsEnvValue({ experimental: { goals: false } }).split(',')).not.toContain('goal_mode');
      settings.PLATINUM_API_KEY = 'test-key';
      const value = featureFlagsEnvValue({ experimental: { goals: false } }).split(',');
      expect(value).toContain('goal_mode');
      expect(value).not.toContain('goals');
    } finally {
      settings.PLATINUM_API_KEY = beforeKey;
      settings.KORTIX_DRIVE_STORAGE_BACKEND = beforeBackend;
      settings.KORTIX_DRIVE_S3_BUCKET = beforeBucket;
    }
  });
  test('artifacts, drives, volumes, and goal_mode follow driveStorageAvailable() on object storage without Platinum', () => {
    const settings = config as {
      PLATINUM_API_KEY?: string;
      KORTIX_DRIVE_STORAGE_BACKEND?: 'auto' | 'platinum' | 'object';
      KORTIX_DRIVE_S3_BUCKET?: string;
    };
    const beforeKey = settings.PLATINUM_API_KEY;
    const beforeBackend = settings.KORTIX_DRIVE_STORAGE_BACKEND;
    const beforeBucket = settings.KORTIX_DRIVE_S3_BUCKET;
    try {
      settings.PLATINUM_API_KEY = '';
      settings.KORTIX_DRIVE_STORAGE_BACKEND = 'object';
      settings.KORTIX_DRIVE_S3_BUCKET = 'cn-drives';
      const withObject = featureFlagsEnvValue({ experimental: { goals: false } }).split(',');
      expect(withObject).toContain('artifacts');
      expect(withObject).toContain('drives');
      expect(withObject).toContain('volumes');
      expect(withObject).toContain('goal_mode');

      settings.KORTIX_DRIVE_S3_BUCKET = '';
      settings.KORTIX_DRIVE_STORAGE_BACKEND = 'auto';
      const withoutDrive = featureFlagsEnvValue({ experimental: { goals: false } }).split(',');
      expect(withoutDrive).not.toContain('artifacts');
      expect(withoutDrive).not.toContain('drives');
      expect(withoutDrive).not.toContain('volumes');
      expect(withoutDrive).not.toContain('goal_mode');
    } finally {
      settings.PLATINUM_API_KEY = beforeKey;
      settings.KORTIX_DRIVE_STORAGE_BACKEND = beforeBackend;
      settings.KORTIX_DRIVE_S3_BUCKET = beforeBucket;
    }
  });
  test('chrome is listed exactly where the API serves Kortix in Chrome, over a stored flag-era `chrome: false`', () => {
    // Graduated 2026-11-24: kortixd withholds the kortix-chrome skill (`kortix-feature-flag: chrome`)
    // and CLIs built before then hide `kortix chrome` unless the box lists it.
    const before = config.KORTIX_CHROME_ENABLED;
    try {
      config.KORTIX_CHROME_ENABLED = true;
      expect(featureFlagsEnvValue({ experimental: { chrome: false } }).split(',')).toContain('chrome');
      expect(featureFlagsEnvValue(null).split(',')).toContain('chrome');
      config.KORTIX_CHROME_ENABLED = false;
      expect(featureFlagsEnvValue({ experimental: { chrome: true } }).split(',')).not.toContain('chrome');
    } finally {
      config.KORTIX_CHROME_ENABLED = before;
    }
  });
  test('env name is the one kortixd and the CLI read', () => {
    expect(FEATURE_FLAGS_ENV_NAME).toBe('KORTIX_FEATURE_FLAGS');
  });
});

