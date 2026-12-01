import math


def distance_between(first, second):
    return math.dist(
        (float(first.x), float(first.y), float(first.z)),
        (float(second.x), float(second.y), float(second.z)),
    )


class Navigation:
    def __init__(self, client, plugin, profiles):
        self.client = client
        self.pathfinder = client.pathfinder
        self.goals = plugin.goals
        self.travel = profiles.travel
        self.walk = profiles.walk
        self.goal_key = None
        self.pathfinder.setMovements(self.travel)

    def has_goal(self, key):
        return key == self.goal_key and self.pathfinder.goal is not None

    def set_goal(self, key, goal):
        self.pathfinder.setGoal(goal, False)
        self.goal_key = key

    def stop(self):
        if self.goal_key is not None:
            self.pathfinder.setGoal(None)
            self.goal_key = None

    def approach_containers(self, positions, reach):
        key = ('containers', tuple((pos.x, pos.y, pos.z) for pos in positions))
        if self.has_goal(key):
            return
        goals = [
            self.goals.GoalLookAtBlock(pos, self.client.world, {'reach': reach})
            for pos in positions
        ]
        self.set_goal(key, self.goals.GoalCompositeAny(goals))
