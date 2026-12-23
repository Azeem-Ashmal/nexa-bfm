/** The words of the country of the business on screen, for text the page writes itself (country.ts does the swapping). */
import { say, type CountryId } from '../engine/index.js';

let now: CountryId = 'SA';
export const setCountry = (c: CountryId | undefined): void => { now = c ?? 'SA'; };
export const country = (): CountryId => now;
/** Page text or HTML in the words of the country. */
export const loc = (html: string): string => say(html, now);
