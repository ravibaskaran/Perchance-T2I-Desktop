import { artStyles, customStyleToArtStyle, type ArtStyle } from '../constants/artStyles';
import { useStylesStore } from '../stores/stylesStore';

/**
 * Resolve a built-in or custom art style by name, falling back to "No Style".
 */
export function resolveStyle(artStyleName: string): ArtStyle {
    if (artStyles[artStyleName]) {
        return artStyles[artStyleName];
    }
    const stylesStore = useStylesStore();
    const custom = stylesStore.getStyleByName(artStyleName);
    if (custom) {
        return customStyleToArtStyle(custom);
    }
    return artStyles['No Style'];
}
