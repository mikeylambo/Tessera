# World + UI art pack / v1
Unbranded procedural art, not AI-painted concept art. Current default repo branch `claude/stoic-shannon-ky8oal` inspected (73ef5839952c1b3f21d86765fa273bcc53bf9755).

Copy `assets/art/` into the project as an art-source directory. Vite runtime integration is not included; use imported URLs or copy runtime files into `public/` as appropriate. Existing `src/render/three/textures.ts` canvas maps and `src/ui/HowToPlay.ts` animated SVGs remain authoritative. Do not replace stone etches or material tint blindly. Keep emissive masks linear, albedo sRGB. Mid-grey textures are neutral variation maps, not physically measured roughness. Skyboxes are LDR backgrounds, not IBL maps.

Current palette preserved: Forbidden violet, Advantage emerald, Glass cyan, Iron dark steel; original brief glyph sheet is explicitly separate. Tutorial cards follow live mechanics and depict current obelisk avatar, pending newer player redesign. Static illustrations supplement existing animated instructions. Daily and Hundred are actual modes; Puzzle is a Chamber concept. Badges are visual candidates, not implemented achievement definitions. No UI copy, game name, key art, or logo baked into imagery. No gameplay changes.

PNG exports are in category directories; editable SVG masters for vector assets are under `assets/art/source/`. All artwork is original procedural geometry. Review at in-game scale before shipping.
