const words = [
    "apple", "banana", "cat", "dog", "elephant", "frog", "giraffe", "house", "ice", "jungle",
    "kite", "lion", "monkey", "night", "ocean", "penguin", "queen", "robot", "sun", "tree",
    "umbrella", "violin", "water", "xylophone", "yoyo", "zebra", "airplane", "boat", "car", "train",
    "computer", "phone", "book", "pencil", "shoe", "hat", "glasses", "clock", "moon", "star",
    "pizza", "burger", "cheese", "cake", "cookie", "bird", "fish", "snake", "spider", "butterfly"
];

const getRandomWords = (count = 3) => {
    const shuffled = [...words].sort(() => 0.5 - Math.random());
    return shuffled.slice(0, count);
};

module.exports = { words, getRandomWords };
