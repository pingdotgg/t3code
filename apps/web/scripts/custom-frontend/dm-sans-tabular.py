"""Adds fixed-width digits to DM Sans, which has none, so `tabular-nums` works in it.

Needs `pip install fonttools brotli`. Takes a latin woff2 of the npm package
@fontsource-variable/dm-sans and writes the copy in src/assets/dm-sans:

    python3 dm-sans-tabular.py dm-sans-latin-wght-normal.woff2 <output.woff2>
"""

import copy
import sys

from fontTools.feaLib.builder import addOpenTypeFeaturesFromString
from fontTools.ttLib import TTFont
from fontTools.ttLib.tables.TupleVariation import TupleVariation
from fontTools.varLib.hvar import add_HVAR
from fontTools.varLib.iup import iup_delta

# Digit width at each end of the weight axis, in the font's normalized coordinates.
WIDTH = {-1: 620, 0: 632, 1: 668}


def width_at(position):
    end = -1 if position < 0 else 1
    return WIDTH[0] + abs(position) * (WIDTH[end] - WIDTH[0])


font = TTFont(sys.argv[1])
glyf, hmtx, gvar = font["glyf"], font["hmtx"], font["gvar"]
cmap = font.getBestCmap()
digits = [cmap[ord(digit)] for digit in "0123456789"]

for name in digits:
    tabular = f"{name}.tf"
    glyph = copy.deepcopy(glyf[name])
    advance, bearing = hmtx[name]
    shift = round((WIDTH[0] - advance) / 2)
    coordinates, control = glyf._getCoordinatesAndControls(name, hmtx.metrics)
    glyph.coordinates.translate((shift, 0))
    glyph.recalcBounds(glyf)
    glyf[tabular] = glyph
    hmtx[tabular] = (WIDTH[0], bearing + shift)

    variations = []
    for variation in gvar.variations[name]:
        deltas = iup_delta(variation.coordinates, coordinates, control.endPts)
        left, right = deltas[-4], deltas[-3]
        wider = width_at(variation.axes["wght"][1]) - WIDTH[0]
        # Keep the shape centered while its own width and the shared one change apart.
        move = (wider - (right[0] - left[0])) / 2 - left[0]
        moved = [(round(x + move), round(y)) for x, y in deltas[:-4]]
        phantom = [(0, 0), (round(wider), 0), *deltas[-2:]]
        variations.append(TupleVariation(variation.axes, moved + phantom))
    gvar.variations[tabular] = variations

rules = "\n".join(f"  sub {name} by {name}.tf;" for name in digits)
addition = TTFont(sys.argv[1])
font.setGlyphOrder(list(glyf.glyphOrder))
addition.setGlyphOrder(font.getGlyphOrder())
del addition["GSUB"]
addOpenTypeFeaturesFromString(
    addition,
    f"languagesystem DFLT dflt;\nlanguagesystem latn dflt;\nfeature tnum {{\n{rules}\n}} tnum;",
    tables=["GSUB"],
)
gsub, extra = font["GSUB"].table, addition["GSUB"].table
lookup = len(gsub.LookupList.Lookup)
gsub.LookupList.Lookup.extend(extra.LookupList.Lookup)
gsub.LookupList.LookupCount = len(gsub.LookupList.Lookup)
record = extra.FeatureList.FeatureRecord[0]
record.Feature.LookupListIndex = [lookup]
index = len(gsub.FeatureList.FeatureRecord)
gsub.FeatureList.FeatureRecord.append(record)
gsub.FeatureList.FeatureCount = index + 1
for script in gsub.ScriptList.ScriptRecord:
    systems = [script.Script.DefaultLangSys] + [r.LangSys for r in script.Script.LangSysRecord]
    for system in filter(None, systems):
        system.FeatureIndex.append(index)
        system.FeatureCount = len(system.FeatureIndex)

add_HVAR(font)
font.flavor = "woff2"
font.save(sys.argv[2])
