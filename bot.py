import json
import logging
import re
import sys
import threading
import time
from pathlib import Path

from javascript import On, require, terminate
from javascript.errors import JavaScriptError

from combat import Combat, HEALING_APPLES, TOTEM, distance_between
from navigation import Navigation

MODE_LOOT = 'loot'
MODE_COMBAT = 'combat'
MODE_FOLLOW = 'follow'
COMMANDS = 'loot | target [<player_name>] | follow <player_name>'
GOLDEN_APPLE_TARGET = 64
TOTEM_LOOT_LIMIT = 20
BOT_NAMES = ['VuaLo', 'TrumSucCac']


logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s [%(levelname)s] %(message)s'
)
logger = logging.getLogger(__name__)

CONFIG_PATH = Path(__file__).with_name('botconfig.json')
with CONFIG_PATH.open(encoding='utf-8') as config_file:
    CONFIG = json.load(config_file)

host = CONFIG['host']
port = CONFIG['port']
bots = []
IGNORE_PLAYERS = CONFIG['ignore_players']
FOOD_ITEMS = set(CONFIG['food_items'])
WEAPON_KEYWORDS = tuple(CONFIG['weapon_keywords'])
LOOT_KEYWORDS = tuple(CONFIG['loot_keywords'] + CONFIG['weapon_keywords'])
EQUIPMENT_LOOT_PRIORITY = {
    material: rank for rank, material in enumerate(
        ('leather', 'wooden', 'golden', 'stone', 'chainmail', 'copper', 'iron', 'diamond', 'netherite'),
        start=4,
    )
}
CONTAINER_BLOCKS = CONFIG['container_blocks']
SEARCH_DISTANCE = CONFIG['search_distance']
INTERACTION_DISTANCE = CONFIG['interaction_distance']
# Mineflayer waits 20 seconds for windowOpen. A late reply after a bridge timeout can break its I/O thread.
CONTAINER_OPEN_TIMEOUT = 25
CONTAINER_RECHECK_SECONDS = 10


class Bot:
    def __init__(self, name, host, port, *, difficulty=None):
        self.name = name
        self.host = host
        self.port = port
        self.bot = None
        self.open_loot_window = None
        self.navigation = None
        self.control_lock = threading.Lock()
        if difficulty is None:
            difficulty = CONFIG.get('bot_difficulty', 'standard')
        self.combat = Combat(self.name, IGNORE_PLAYERS, BOT_NAMES, self.control_lock, difficulty)
        self.mode = MODE_LOOT
        self.player_name = None
        self.running = False
        self.checked_containers = {}
        self.loot_inventory_priorities = {}
        self.loot_complete = False
        self.inventory_full_warned = False

    def set_mode(self, mode, player_name=None):
        with self.control_lock:
            if mode == MODE_LOOT and self.loot_complete:
                self.checked_containers.clear()
                self.loot_complete = False
            if (mode in (MODE_LOOT, MODE_COMBAT, MODE_FOLLOW)
                    and (mode, player_name) != (self.mode, self.player_name)):
                self.mode, self.player_name = mode, player_name
                self.combat.reset_expert_read()
                if self.bot is not None:
                    if self.navigation is not None:
                        self.navigation.stop()
                    self.bot.clearControlStates()
                logger.info('[%s] Mode: %s', self.name, f'{mode} {player_name}' if player_name else mode)
            return self.mode

    def start(self):
        mineflayer = require('./node_modules/mineflayer/index.js')
        pathfinder = require('./node_modules/mineflayer-pathfinder/index.js')
        retreat_hop = require('./retreat_hop.js')
        self.open_loot_window = require('./loot_window.js')
        self.running = True
        logger.info('[%s] Connecting to %s:%s with %s difficulty', self.name, self.host, self.port, self.combat.difficulty)
        self.bot = mineflayer.createBot({
            'host': self.host,
            'port': self.port,
            'username': self.name,
            'version': '1.21.11',
            'auth': 'offline',
            'hideErrors': False,
        })
        self.bot.loadPlugin(pathfinder.pathfinder)

        @On(self.bot, 'login')
        def login(*args):
            logger.info('[%s] Login successful', self.name)

        workers_started = False

        @On(self.bot, 'spawn')
        def spawn(*args):
            nonlocal workers_started
            if workers_started:
                return
            with self.control_lock:
                self.navigation = Navigation(self.bot, pathfinder, retreat_hop)
            workers_started = True
            logger.info('[%s] Spawned; starting workers', self.name)
            threading.Thread(target=self.chasing, daemon=True).start()
            threading.Thread(target=self.inventory, daemon=True).start()

        @On(self.bot, 'error')
        def error(*args):
            logger.error('[%s] Mineflayer error: %s', self.name, args[-1] if args else 'unknown')

        @On(self.bot, 'kicked')
        def kicked(*args):
            logger.warning('[%s] Kicked: %s', self.name, args[-1] if args else 'unknown')

        @On(self.bot, 'end')
        def end(*args):
            logger.warning('[%s] Connection ended', self.name)
            self.running = False

    def inventory(self):
        logger.info('[%s] Inventory worker started', self.name)
        while self.running:
            try:
                inventory = self.bot.inventory
                items = list(inventory.items())
                with self.control_lock:
                    mode, player_name = self.mode, self.player_name
                if mode == MODE_COMBAT:
                    try:
                        self.combat.equip_totem(self.bot, items)
                    except JavaScriptError as error:
                        logger.warning('[%s] Could not equip totem: %s', self.name, error.js.partition('\n')[0])
                healed = self.combat.consume_healing_apple(
                    self.bot, items, self.navigation, combat_mode=mode == MODE_COMBAT, player_name=player_name
                )
                if not healed and self.bot.food <= 14:
                    food = next((item for item in items if self.is_food(getattr(item, 'name', ''))), None)
                    if food is not None:
                        with self.combat.hand_lock:
                            self.bot.equip(food, 'hand')
                            self.combat.last_weapon_swap = time.monotonic()
                            self.bot.consume()

                armor = {
                    destination: self.bot.inventory.slots[self.bot.getEquipmentDestSlot(destination)]
                    for destination in ('head', 'torso', 'legs', 'feet')
                }
                weapons = []
                for item in items:
                    name = getattr(item, 'name', '')
                    if 'helmet' in name:
                        destination = 'head'
                    elif 'chestplate' in name:
                        destination = 'torso'
                    elif 'leggings' in name:
                        destination = 'legs'
                    elif 'boots' in name:
                        destination = 'feet'
                    elif self.is_weapon(name):
                        weapons.append(item)
                        continue
                    else:
                        continue
                    if not armor[destination]:
                        self.bot.equip(item, destination)
                        armor[destination] = item

                if weapons:
                    self.combat.equip_weapon(self.bot, weapons, prefer_sword=self.mode == MODE_COMBAT)

                if self.mode == MODE_LOOT:
                    self.loot_nearby_containers()
            except Exception:
                logger.exception('[%s] Error in inventory worker', self.name)
            time.sleep(2)

    @staticmethod
    def is_food(name):
        return name in FOOD_ITEMS

    def find_container_positions(self, block_ids):
        return list(self.bot.findBlocks({
            'matching': block_ids,
            'maxDistance': SEARCH_DISTANCE,
            'count': 16,
        }))

    def loot_nearby_containers(self):
        owned, apples, totems = self.loot_inventory()
        if apples >= GOLDEN_APPLE_TARGET:
            if not self.loot_complete:
                self.finish_looting(apples)
            return
        if self.loot_complete:
            self.loot_complete = False
            self.checked_containers.clear()
            logger.info('[%s] Golden apples: %d/%d. Resuming looting.', self.name, apples, GOLDEN_APPLE_TARGET)
        if self.inventory_full_warned and self.bot.inventory.emptySlotCount() == 0:
            return

        if any(owned.get(kind, -1) < priority for kind, priority in self.loot_inventory_priorities.items()):
            self.checked_containers.clear()
        self.loot_inventory_priorities = owned

        block_ids = []
        for name in CONTAINER_BLOCKS:
            block = self.bot.registry.blocksByName[name]
            if block is not None:
                block_ids.append(block.id)

        pending = []
        for position in self.find_container_positions(block_ids) if block_ids else ():
            if self.mode != MODE_LOOT:
                return
            block = self.bot.blockAt(position)
            if not block:
                continue
            key = self.container_key(block)
            if self.checked_containers.get(key, 0) > time.monotonic():
                continue
            if (distance_between(self.bot.entity.position, block.position) > INTERACTION_DISTANCE
                    or not self.bot.canSeeBlock(block)):
                pending.append(block.position)
                continue

            with self.control_lock:
                if self.mode != MODE_LOOT:
                    return
                self.navigation.stop()
            window = self.open_loot_window(self.bot, block, timeout=CONTAINER_OPEN_TIMEOUT)
            if window is None:
                continue
            valuable = self.loot_container(window, owned, apples, totems)
            if valuable is None:
                return
            self.checked_containers[key] = time.monotonic() + CONTAINER_RECHECK_SECONDS
            if valuable:
                return

        with self.control_lock:
            if self.mode != MODE_LOOT:
                return
            if pending:
                self.navigation.approach_containers(pending, INTERACTION_DISTANCE)
            else:
                self.navigation.stop()

    @staticmethod
    def container_key(block):
        position = block.position
        return int(position.x), int(position.y), int(position.z)

    def loot_inventory(self):
        owned = {}
        apples = 0
        totems = 0
        # Mineflayer lists the held stack first in equipment and also includes it in inventory.items().
        equipped = list(self.bot.entity.equipment)[1:]
        for item in (*self.bot.inventory.items(), *equipped):
            name = getattr(item, 'name', '')
            if name in HEALING_APPLES:
                apples += item.count
            elif name == TOTEM:
                totems += item.count
            if self.is_loot(name):
                kind = self.loot_kind(name)
                owned[kind] = max(owned.get(kind, -1), self.loot_priority(name))
        return owned, apples, totems

    def finish_looting(self, apples):
        with self.control_lock:
            if self.mode == MODE_LOOT:
                self.loot_complete = True
                self.navigation.stop()
                logger.info('[%s] Looting complete: %d golden apples', self.name, apples)

    def loot_container(self, container, owned=None, apples=0, totems=0):
        """Return whether anything was taken, or None if the current scan should end."""
        try:
            if self.mode != MODE_LOOT or self.loot_complete:
                return None
            if owned is None:
                owned, apples, totems = self.loot_inventory()
            if apples >= GOLDEN_APPLE_TARGET:
                return None
            contents = container.containerItems()
            if contents is None:
                return None
            items = sorted(
                (item for item in contents if self.is_loot(getattr(item, 'name', ''))),
                key=lambda item: self.loot_priority(item.name),
                reverse=True,
            )
            looted = False
            for item in items:
                kind = self.loot_kind(item.name)
                priority = self.loot_priority(item.name)
                is_apple = item.name in HEALING_APPLES
                is_totem = item.name == TOTEM
                if is_totem:
                    if totems >= TOTEM_LOOT_LIMIT:
                        continue
                elif not is_apple and priority <= owned.get(kind, -1):
                    continue
                if self.bot.inventory.emptySlotCount() == 0:
                    break
                try:
                    count = item.count if kind == 'food' else 1
                    if is_apple:
                        count = min(count, GOLDEN_APPLE_TARGET - apples)
                    if container.withdraw(item.type, getattr(item, 'metadata', None), count) is False:
                        return None
                except Exception as error:
                    details = error.js if isinstance(error, JavaScriptError) else str(error)
                    message = details.partition('\n')[0].strip().removeprefix('Error: ')
                    if message in ('Unable to withdraw, Bot inventory is full.', 'destination full'):
                        break
                    logger.warning('[%s] Could not withdraw %s: %s', self.name, item.name,
                                   message or type(error).__name__)
                else:
                    owned[kind] = max(owned.get(kind, -1), priority)
                    looted = True
                    self.inventory_full_warned = False
                    if is_apple:
                        apples += count
                        if apples == GOLDEN_APPLE_TARGET:
                            # Verify the player inventory on the next pass, after the window closes.
                            return None
                    elif is_totem:
                        totems += count
            else:
                return looted

            if not self.inventory_full_warned:
                print(f'[{self.name}]: inventory is full', flush=True)
                self.inventory_full_warned = True
            return None
        finally:
            container.close()

    @staticmethod
    def is_weapon(name):
        return any(part in name for part in WEAPON_KEYWORDS)

    @classmethod
    def is_loot(cls, name):
        return (name == TOTEM or name in HEALING_APPLES or cls.is_food(name)
                or any(part in name for part in LOOT_KEYWORDS))

    @classmethod
    def loot_kind(cls, name):
        if name in HEALING_APPLES or cls.is_food(name):
            return 'food'
        return name.rpartition('_')[2]

    @classmethod
    def loot_priority(cls, name):
        if name in HEALING_APPLES:
            return len(HEALING_APPLES) - HEALING_APPLES.index(name)
        if cls.is_food(name):
            return 0
        return EQUIPMENT_LOOT_PRIORITY.get(name.partition('_')[0], 3)

    def chasing(self):
        logger.info('[%s] Chase worker started', self.name)
        while self.running:
            try:
                with self.control_lock:
                    if not self.running:
                        return
                    if self.mode == MODE_COMBAT:
                        target, distance = self.combat.find_target(self.bot, self.player_name)
                        self.combat.tick(self.bot, target, distance, time.monotonic(), self.navigation)
                    elif self.mode == MODE_FOLLOW and not self.combat.healing:
                        target, _ = self.combat.find_target(self.bot, self.player_name, for_attack=False)
                        if target is None or self.bot.health <= 0:
                            self.navigation.stop()
                        else:
                            self.navigation.follow(target)
            except Exception:
                logger.exception('[%s] Error in chase worker', self.name)
            time.sleep(0.05)


def handle_command(roster, command):
    words = command.split()
    if not words:
        return
    verb, *args = words
    verb = verb.lower()
    if verb == 'loot':
        if args:
            logger.warning('Usage: loot')
            return
        mode = MODE_LOOT
    elif verb == 'target':
        if len(args) > 1:
            logger.warning('Usage: target [<player_name>]')
            return
        mode = MODE_COMBAT
    elif verb == 'follow':
        if len(args) != 1:
            logger.warning('Usage: follow <player_name>')
            return
        mode = MODE_FOLLOW
    else:
        logger.warning('Unknown command %r. Commands: %s', verb, COMMANDS)
        return

    player_name = args[0] if args else None
    if player_name is not None and not re.fullmatch(r'[A-Za-z0-9_]{1,16}', player_name):
        logger.warning('Invalid player name %r. Use 1–16 letters, digits, or underscores.', player_name)
        return
    for current in roster:
        current.set_mode(mode, player_name.lower() if player_name else None)


def read_commands():
    logger.info('Type a command and press Enter. Commands: %s', COMMANDS)
    try:
        for line in sys.stdin:
            handle_command(bots, line)
    except KeyboardInterrupt:
        for bot in bots:
            bot.running = False


def main():
    try:
        for name in BOT_NAMES:
            bot = Bot(name, host, port)
            bots.append(bot)
            bot.start()
            time.sleep(1)
        if bots:
            threading.Thread(target=read_commands, daemon=True).start()
        while any(bot.running for bot in bots):
            time.sleep(0.5)
    finally:
        for bot in bots:
            bot.running = False
            if bot.bot is not None:
                bot.bot.quit()
        terminate()


if __name__ == '__main__':
    main()
