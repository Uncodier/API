// The opaque frame can't import UI components or fetch artwork. Its swatches use
// only fixed paths and labels, never a media URL, filename or authored alt text.
const paths = {
  image: 'M3 3h18v18H3z M5 17l4-4 3 3 4-6 4 5 M7 8h2',
  video: 'M3 5h18v14H3z M10 9l5 3-5 3z',
  audio: 'M3 9h4l5-4v14l-5-4H3z M16 8a6 6 0 0 1 0 8 M19 5a10 10 0 0 1 0 14',
  svg: 'M12 2l10 10-10 10L2 12z M8 12l4-4 4 4-4 4z',
  file: 'M5 2h9l5 5v15H5z M14 2v6h5 M8 13h8 M8 17h6',
}
const labels = { image: 'Image placeholder', video: 'Video placeholder', audio: 'Audio placeholder', svg: 'SVG placeholder', file: 'File placeholder' }

export function framePlaceholder(kind: keyof typeof paths) {
  return `<span data-cv-fallback="${kind}" role="img" aria-label="${labels[kind]}"><svg aria-hidden="true" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[kind]}"/></svg></span>`
}