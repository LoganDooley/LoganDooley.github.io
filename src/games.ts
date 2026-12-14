export interface Game {
    title: string;
    studio: string;
    role: string;
    status: "Released" | "Upcoming";
    summary: string;
    image?: string;
    imageAlt?: string;
    link?: string;
}

export const GAMES: Game[] = [
    {
        title: "Maneater 2",
        studio: "Demiurge Studios",
        role: "Software Engineer",
        status: "Upcoming",
        summary: "Game systems and graphics engineering.",
        link: "https://store.steampowered.com/app/3603000/Maneater_2/"
    },
    {
        title: "Marvel Snap",
        studio: "Demiurge Studios",
        role: "Software Engineer",
        status: "Released",
        summary: "Full stack engineering.",
        link: "https://marvelsnap.com/"
    },
];