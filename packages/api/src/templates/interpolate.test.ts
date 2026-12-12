import { describe, expect, it } from 'vitest';
import { leadTemplateValues, parseTemplate, renderTemplate } from './interpolate.js';

describe('parseTemplate', () => {
  it('lists unique variables in first-seen order, with or without fallbacks and spaces', () => {
    const parsed = parseTemplate('Hi {{first_name}}, {{ company | your team }} and {{first_name}} again {{topic}}');
    expect(parsed).toEqual({ variables: ['first_name', 'company', 'topic'], invalid: [] });
  });

  it('reports malformed tokens instead of silently ignoring them', () => {
    const parsed = parseTemplate('Hi {{First Name}}, {{}} {{1st}} {{ok_name}}');
    expect(parsed.variables).toEqual(['ok_name']);
    expect(parsed.invalid).toEqual(['{{First Name}}', '{{}}', '{{1st}}']);
  });

  it('rejects names over 40 characters and fallbacks over 200 characters', () => {
    expect(parseTemplate(`{{${'a'.repeat(41)}}}`).invalid).toHaveLength(1);
    expect(parseTemplate(`{{a|${'x'.repeat(201)}}}`).invalid).toHaveLength(1);
    expect(parseTemplate(`{{${'a'.repeat(40)}|${'x'.repeat(200)}}}`).invalid).toHaveLength(0);
  });

  it('rejects a variable nested inside another variable', () => {
    const parsed = parseTemplate('Hello {{name|{{secret}}}}');
    expect(parsed.invalid).toEqual(['{{name|{{secret}}}}']);
  });

  it('rejects unclosed variables but allows single braces around a valid token', () => {
    expect(parseTemplate('Hi {{first_name').invalid).toEqual(['{{first_name']);
    expect(parseTemplate('Hi {{first_name}').invalid).toEqual(['{{first_name}']);
    expect(parseTemplate('Hi {{a}} and {{b').invalid).toEqual(['{{b']);
    expect(parseTemplate('{{{first_name}}}')).toEqual({ variables: ['first_name'], invalid: [] });
  });

  it('rejects a {{ that only appears once tokens are removed', () => {
    expect(parseTemplate('{{{a}}{').invalid).toEqual(['{{']);
  });

  it('returns nothing for a body without tokens', () => {
    expect(parseTemplate('Plain text { not a token }')).toEqual({ variables: [], invalid: [] });
  });
});

describe('renderTemplate', () => {
  it('fills every known variable', () => {
    const result = renderTemplate('Hey {{first_name}}, how is {{company}}?', { first_name: 'Sarah', company: 'Layercraft' });
    expect(result).toEqual({ text: 'Hey Sarah, how is Layercraft?', missing: [] });
  });

  it('uses the inline fallback when a value is missing, null, or blank', () => {
    const body = 'Hi {{first_name|there}} at {{company|your team}} on {{topic|outreach}}';
    const result = renderTemplate(body, { first_name: null, company: '   ' });
    expect(result).toEqual({ text: 'Hi there at your team on outreach', missing: [] });
  });

  it('leaves unfilled tokens in place and reports each missing variable once', () => {
    const result = renderTemplate('{{company}} / {{company}} / {{first_name}}', { first_name: 'Ali' });
    expect(result).toEqual({ text: '{{company}} / {{company}} / Ali', missing: ['company'] });
  });

  it('allows an empty fallback to blank a variable on purpose', () => {
    expect(renderTemplate('Hi{{company|}}!', {}).text).toBe('Hi!');
  });

  it('does not re-scan substituted values, so lead data cannot inject tokens', () => {
    const result = renderTemplate('Bio: {{bio}}', { bio: '{{secret}} and {{first_name}}' });
    expect(result).toEqual({ text: 'Bio: {{secret}} and {{first_name}}', missing: [] });
  });

  it('ignores inherited object keys like constructor', () => {
    const result = renderTemplate('Hi {{constructor}}', {});
    expect(result).toEqual({ text: 'Hi {{constructor}}', missing: ['constructor'] });
  });

  it('trims values and leaves malformed tokens as literal text', () => {
    const result = renderTemplate('{{first_name}} {{First Name}}', { first_name: '  Sarah  ' });
    expect(result).toEqual({ text: 'Sarah {{First Name}}', missing: [] });
  });
});

describe('leadTemplateValues', () => {
  it('derives first_name, name, username, and location from a CRM lead', () => {
    expect(leadTemplateValues({ displayName: 'Sarah Chen', username: '@sarahbuilds', location: ' Lahore ' })).toEqual({
      name: 'Sarah Chen',
      first_name: 'Sarah',
      username: 'sarahbuilds',
      location: 'Lahore',
    });
  });

  it('strips emoji and separators around the first name', () => {
    expect(leadTemplateValues({ displayName: '🚀 Sarah | Founder', username: 's', location: null }).first_name).toBe('Sarah');
    expect(leadTemplateValues({ displayName: 'Ali, CEO', username: 'a', location: null }).first_name).toBe('Ali');
  });

  it('takes the first word with a letter as-is, so a title like "Dr." becomes the first name', () => {
    // Known rule, kept on purpose: we do not guess honorifics. Users can override with `values`.
    expect(leadTemplateValues({ displayName: 'Dr. Sarah Chen', username: 's', location: null }).first_name).toBe('Dr');
  });

  it('omits fields the lead does not have so fallbacks can apply', () => {
    const values = leadTemplateValues({ displayName: '🚀🚀', username: '', location: null });
    expect(values).toEqual({ name: '🚀🚀' });
    expect(renderTemplate('Hi {{first_name|there}}', values).text).toBe('Hi there');
  });
});
