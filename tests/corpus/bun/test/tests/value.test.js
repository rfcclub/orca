import { test, expect } from 'bun:test';
import { value } from '../source.js';

test('[value-two] the value is two', () => expect(value).toBe(2));
