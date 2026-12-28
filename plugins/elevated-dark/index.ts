import type { PluginContext } from "@getpaseo/plugin";

// Paseo 0.5 to 0.7 builds its whole theme from these eight colors, so most of them do several jobs:
//   background  sidebar, chat, terminal, and the text on accent buttons
//   raised      cards, the composer and hovered rows
//   control     menus, inputs, the selected row and tab
//   border      every outline, but also your message bubbles, secondary buttons and badges
//   ring        no focus ring: placeholders, faint text and quiet icons
//   accent      primary buttons, switches, focus outlines and links
// Status, diff and syntax colors are fixed by the app.
//
// The daemon cuts `plugin.addTheme(...)` statements out of its own bundle by name, so keep each one
// a plain statement on `plugin`.
export default function contribute(plugin: PluginContext) {
  plugin.addTheme({
    id: "emerald",
    name: "Elevated Emerald",
    appearance: "dark",
    colors: {
      background: "#0f1213",
      raised: "#22292c",
      control: "#2f393d",
      border: "#3f4b50",
      ring: "#9ba8ab",
      mutedForeground: "#bcc7c8",
      foreground: "#f4f7f6",
      accent: "#17c78d",
    },
  });
  plugin.addTheme({
    id: "azure",
    name: "Elevated Azure",
    appearance: "dark",
    colors: {
      background: "#0d1118",
      raised: "#1f2733",
      control: "#2d3746",
      border: "#3c495c",
      ring: "#9ba7bb",
      mutedForeground: "#bac4d4",
      foreground: "#f3f6fb",
      accent: "#5aa9ff",
    },
  });
  plugin.addTheme({
    id: "contrast",
    name: "Elevated Contrast",
    appearance: "dark",
    colors: {
      background: "#000000",
      raised: "#181d1f",
      control: "#293134",
      border: "#3f4b50",
      ring: "#a6b2b5",
      mutedForeground: "#d0d9da",
      foreground: "#ffffff",
      accent: "#2ee6a6",
    },
  });
  return () => {};
}
