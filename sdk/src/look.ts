/** How the studio looks. What Settings changes, and what `theme` takes. */

/** Two colours, as `#rrggbb`. The studio works out the rest from them: panels, lines, hover, text that can be read. */
export interface Paint {
  background?: string
  accent?: string
}
export type ThemeName = 'stroke' | 'black' | 'graphite' | 'paper' | 'midnight' | 'grove' | 'ember' | 'iris' | 'rose'
export interface Look {
  /** Light or dark for everyone. With the system when left out. */
  mode?: 'light' | 'dark'
  /** One of the themes that come with the studio. */
  theme?: ThemeName
  /** Colours of your own, over the theme's. */
  light?: Paint
  dark?: Paint
  /** How strong lines and quiet text are: 0 to 100, 50 when left out. */
  contrast?: number
  /** A typeface on the person's computer, for the interface. Adwaita Sans, which comes with the studio, when left out. */
  font?: string
  /** And one for the rows and the SQL. Adwaita Mono when left out. */
  mono?: string
  /** Text size in pixels: 11 to 18, 13 when left out. */
  size?: number
  /** Corners in pixels: 0 to 14, 8 when left out. */
  radius?: number
  density?: 'compact' | 'normal' | 'roomy'
  /** Lines between cells. */
  lines?: 'all' | 'rows' | 'none'
  /** Every other row a little darker. */
  stripes?: boolean
  /** Column types in the header. On when left out. */
  types?: boolean
  /** Row counts in the sidebar. On when left out. */
  counts?: boolean
  sidebar?: 'left' | 'right'
  /** CSS on top of it all. It can't load anything: no `url()`, no `@import`. */
  css?: string
}
