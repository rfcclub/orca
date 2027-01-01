import { it, expect } from 'vitest';
import { value } from '../source.js';

it('[value-two] the value is two', () => expect(value).toBe(2));
