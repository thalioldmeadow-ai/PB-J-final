import type { ThemeType } from '../types';

/**
 * The colours the Home Screen widgets use, taken from the app's theme classes
 * in src/index.css so a widget looks like the app around it.
 *
 * - background: the widget surface (the theme's --card)
 * - card: small chips and circles on it (--muted)
 * - ink: text (--foreground)
 * - muted: secondary text (--muted-foreground)
 * - accent: ticks and buttons (--accent), with accentInk on top (--accent-foreground)
 * - highlight: warm highlights such as a period day (--primary)
 * - soft: quiet lines and fills (--border)
 */
export interface WidgetPalette {
  name: string;
  background: string;
  card: string;
  ink: string;
  muted: string;
  accent: string;
  accentInk: string;
  highlight: string;
  soft: string;
}

const BEIGE: WidgetPalette = {
  name: 'beige',
  background: '#f2ede3',
  card: '#ded5c5',
  ink: '#191613',
  muted: '#6a5a47',
  accent: '#38452f',
  accentInk: '#f6f1e7',
  highlight: '#7c3b23',
  soft: '#c6b79e',
};

const PALETTES: Record<string, WidgetPalette> = {
  beige: BEIGE,
  orange: {
    name: 'orange',
    background: '#f6e9d7',
    card: '#e5d0b4',
    ink: '#2a1409',
    muted: '#7a4a2a',
    accent: '#74290f',
    accentInk: '#fbf3e6',
    highlight: '#a8401a',
    soft: '#cfa982',
  },
  green: {
    name: 'green',
    background: '#ecf0e1',
    card: '#d2dac2',
    ink: '#16200f',
    muted: '#45543a',
    accent: '#273f22',
    accentInk: '#f2f4e8',
    highlight: '#3c5a34',
    soft: '#adb99a',
  },
  blue: {
    name: 'blue',
    background: '#e8eef1',
    card: '#cdd8de',
    ink: '#0d1c24',
    muted: '#3f5b69',
    accent: '#1d3a4a',
    accentInk: '#eff4f6',
    highlight: '#2c4f63',
    soft: '#a7b8c2',
  },
  pink: {
    name: 'pink',
    background: '#f2e8e4',
    card: '#dfccc7',
    ink: '#2a1218',
    muted: '#6b4049',
    accent: '#66232f',
    accentInk: '#f9eff0',
    highlight: '#8a3948',
    soft: '#c9aaa4',
  },
  dark: {
    name: 'dark',
    background: '#1c1915',
    card: '#262119',
    ink: '#e7ded0',
    muted: '#a2968a',
    // Dark ticks and buttons use the app's orange buttons (--primary), as
    // TBear chose, and the sage green (--accent) for highlights instead.
    accent: '#c17a45',
    accentInk: '#14120f',
    highlight: '#9aab84',
    soft: '#3a342b',
  },
};

/** The palette for a theme. Themes the stylesheet has no class for look beige, as in the app. */
export const widgetPalette = (theme: ThemeType | string | undefined): WidgetPalette => {
  const name = theme === 'vibrant' ? 'orange' : theme;
  return (name && PALETTES[name]) || BEIGE;
};
