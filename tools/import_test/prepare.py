"""Import test, step 1: download in-scope pepe/wojak collections and make 4chan-like thumbnails.

Writes work/list.json and work/thumbs/<i>.jpg (thumbnails stay on the Actions runner, never committed).
Nothing here touches the filter list, the data branch or the training labels.
"""
import hashlib
import io
import json
import os
import sys
import zipfile

from huggingface_hub import snapshot_download
from PIL import Image

WORK = sys.argv[1] if len(sys.argv) > 1 else 'work'
THUMB = 250          # 4chan thumbnails are at most 250 px on the long side; the collector hashes those
EXT = ('.png', '.jpg', '.jpeg', '.webp', '.gif')

# clayshoaf/Wojaks folders judged in scope (wojak/soyjak/pepe templates). Left out on purpose:
# Rage (rage comics), Animal, Alien, Objakt, Blobjak (the owner rejects blob figures), Craig, Bruce,
# unsorted, and the girl-character folders (Abusive_Wife, Arthoe, Ashbie_and_Enbie_Girl, Daddys_Girl,
# Doomer_Girl, E-Thot, Hooker, Tomboy, Trad_Wife, Yes_Honey).
CLAY_FOLDERS = ['4_Yes_Chad'] + ['5_' + f for f in [
    'Blackjak', 'Bloomer', 'Boomer', 'Brainiak', 'Brainlet', 'Coomer', 'Crying_Wojak', 'Doomer',
    'Feels_Good', 'Front_Wojak', 'Grey_Chad', 'Groomer', 'Grug', 'Handsome_Wojak', 'NPC', 'Oomer', 'Pepe',
    'Poljak', 'Shroomjak', 'Smugjak', 'Soyjak', 'Stronkjak', 'Tired_Wojak', 'Trad_Boywife', 'Twinkjak',
    'Withered_Wojak', 'Wojak_with_Background', 'Zoomer']]

os.makedirs(os.path.join(WORK, 'thumbs'), exist_ok=True)
items, seen = [], set()


def add(src, folder, data):
    md5 = hashlib.md5(data).hexdigest()
    if md5 in seen:
        return
    try:
        im = Image.open(io.BytesIO(data))
        im.seek(0)
        im = im.convert('RGB')
    except Exception:
        return
    seen.add(md5)
    im.thumbnail((THUMB, THUMB), Image.BICUBIC)
    i = len(items)
    im.save(os.path.join(WORK, 'thumbs', f'{i}.jpg'), 'JPEG', quality=85)
    items.append({'i': i, 'src': src, 'folder': folder, 'md5': md5})


clay = snapshot_download('clayshoaf/Wojaks', repo_type='dataset', local_dir=os.path.join(WORK, 'clay'),
                         allow_patterns=[f + '/*' for f in CLAY_FOLDERS] + ['1_Wojak.zip'])
for folder in CLAY_FOLDERS:
    d = os.path.join(clay, folder)
    if not os.path.isdir(d):
        print('missing folder', folder)
        continue
    for name in sorted(os.listdir(d)):
        if name.lower().endswith(EXT):
            add(f'clayshoaf/{folder}/{name}', folder, open(os.path.join(d, name), 'rb').read())
z = os.path.join(clay, '1_Wojak.zip')
if os.path.exists(z):
    with zipfile.ZipFile(z) as zf:
        for n in sorted(zf.namelist()):
            if n.lower().endswith(EXT):
                add(f'clayshoaf/1_Wojak.zip/{n}', '1_Wojak', zf.read(n))

pepe = snapshot_download('ebowwa/pepe', repo_type='dataset', local_dir=os.path.join(WORK, 'ebowwa'),
                         allow_patterns=['images/*'])
d = os.path.join(pepe, 'images')
for name in sorted(os.listdir(d)) if os.path.isdir(d) else []:
    if name.lower().endswith(EXT):
        add(f'ebowwa/pepe/{name}', 'ebowwa_pepe', open(os.path.join(d, name), 'rb').read())

json.dump(items, open(os.path.join(WORK, 'list.json'), 'w'))
by = {}
for it in items:
    by[it['folder']] = by.get(it['folder'], 0) + 1
print(len(items), 'distinct images', json.dumps(by))
